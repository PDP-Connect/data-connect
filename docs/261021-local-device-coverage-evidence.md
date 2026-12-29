# Local device terminal coverage contract

Status: decision for linked data-connectors and data-connect PRs. PR #553 cannot restore reported-collected coverage until new signed connector releases are pinned.

## Regression

The five pinned local releases (Claude Code 0.3.24, Codex 0.3.15, Google Takeout 0.1.22, iMessage 0.1.21, Apple Photos 0.1.22) no longer emit coverage_diagnostics. Their PROGRESS lines and stderr run diagnostics are not terminal coverage evidence. In data-connect, retired diagnostic records from old devices are accepted for compatibility but grant no coverage credit. These releases provide no typed DONE verdict, so the server's local coverage axis remains unknown. Earlier evidence in PR #553 proposed RUN_COVERAGE; the DONE decision here supersedes that message choice.

The five pins live in `packages/local-collector/src/generated/collection-profile-pins.generated.ts`. Their signed profile artifacts were inspected alongside version-matched emitters in data-connectors at `5f501848d`. Each entrypoint emits `PROGRESS`, `SKIP_RESULT`, and `DONE`, but no typed exhaustive per-store verdict. Other connectors may still declare `coverage_diagnostics`; those records retain their manifest identity and ingestion behavior without granting terminal coverage credit.

| Pin | End-of-run evidence |
| --- | --- |
| Claude Code 0.3.24 | `STATE`, human `PROGRESS`, and failure-specific `SKIP_RESULT`; `runConnector` supplies `DONE`. |
| Codex 0.3.15 | Human `PROGRESS` for outstanding work and `DONE` with status and record count; failures use `SKIP_RESULT`. |
| Google Takeout 0.1.22 | `PROGRESS` and a separate bounded stderr coverage diagnostic; missing inputs can emit `SKIP_RESULT`. |
| iMessage 0.1.21 | `PROGRESS`, per-stream `STATE`, and `SKIP_RESULT` for missing tables or unusable dates. |
| Apple Photos 0.1.22 | `PROGRESS`, a separate bounded stderr coverage diagnostic, and `SKIP_RESULT` for missing exports. |

Stderr diagnostics may be omitted or truncated. A successful `DONE`, `STATE` checkpoint, record count, progress line, or absence of skips does not prove every requested stream and scope was covered.

## Step 1: message decision

Extend the existing DONE message with optional typed coverage. DONE is already the required final message. The collector retains one DONE in `packages/collector-runtime/src/collector-runner.ts`, rejects output after it, and decides whether to send a durable terminal commit. This binds the verdict to successful termination without an extra message or duplicate-event state machine. Existing DONE messages without coverage remain valid and yield unknown coverage.

| Candidate | Type and validation | Persistence and terminal fit |
| --- | --- | --- |
| DONE | packages/connector-protocol/src/connector-runtime-protocol.ts:879-891 types status, count and error. collector-runner.ts:1829 parses JSONL with a cast, so the new field needs explicit runtime validation. | The collector retains it; the authenticated terminal commit endpoint validates and persists terminal facts in reference-implementation/operations/local-device-terminal-collection.ts:42-141. Its final-message semantics fit. |
| PROGRESS | connector-runtime-protocol.ts:793-804 types owner-facing text and optional counts. connector-diagnostic.ts:4-77 writes best-effort bounded stderr, outside the protocol. | Neither is retained as terminal proof. A mid-run line can precede failure or truncation. |
| STATE | connector-runtime-protocol.ts:791 types a stream cursor; collector-runner.ts:1650-1662 buffers only in-scope checkpoint state. | A cursor is a resume position, not enumeration status. Some streams have none. |
| SKIP_RESULT | connector-runtime-protocol.ts:808-846 types a specific skip with reason, message, optional diagnostics and continuation. | One omission does not enumerate every store; absence of skips does not prove completeness. The collector does not retain it as terminal facts. |
| STREAM_EVIDENCE | connector-runtime-protocol.ts:842-885 types measured state-stream detail counts. | It is reference-only, can arrive before completion, and does not enumerate local stores or assert a terminal scope. |
| RUN_COVERAGE | No current protocol message. The earlier proposal adds a pre-DONE event and ordering rules. | The optional DONE field has the needed terminal semantics, so a new message is unnecessary. |

The existing local-device run-coverage summaries and packages/polyfill-connectors/src/connector-diagnostic.ts stderr helper may supply inputs to a verdict, but they do not carry a typed protocol verdict and are not persisted as one. Old record-backed diagnostic status lists lack store IDs; the v2 path retains them in `DONE.coverage` without another event or ordering rule.

## Typed field

DONE.coverage has version 1, collection_scope, and streams. Each stream has stream, scoped, and stores. Each store has store and status. The closed status enum is collected, partial, unavailable, failed.

- collected: the requested region was fully enumerated and all supported records were handled; an honestly verified empty region counts.
- partial: a supported item was skipped, deferred, unsupported, or remains pending.
- unavailable: the source store was absent or inaccessible before enumeration.
- failed: enumeration or classification began but did not complete.

Only collected can support a reported-collected verdict. START.collection_scope carries the collector's canonical collectorScopeFingerprint; unscoped is an explicit value. DONE.coverage.collection_scope must echo it. The verdict lists exactly every requested stream and every store in each stream's signed manifest coverage inventory, with no duplicates or extras. The server admits a selected-stream subset when each reported stream matches its signed inventory; the read model dates the reported streams with the proof's as-of and shows the connection as reported collected only when every required stream is reported collected. Store IDs are opaque to the app. A stream without inventory cannot prove coverage. scoped is true only if the connector enforced the requested boundary during enumeration. A stream without `scoped: true` proves nothing: in an `unscoped` run that is a whole-run rejection (no stream is evidence); in a bounded run the stream's reported-collected and `inventory_only` statuses read unknown, while its `partial`, `unavailable`, and `failed` statuses stay visible and the other streams keep their conditions.

The collector validates the typed field before accepting it. It carries store IDs and statuses in a version 2 terminal commit only after successful DONE, complete scan, drained outbox, and durable checkpoint. The server validates the commit against authenticated device/source/connector identity, boundary, manifest inventory, status enum and commit ID. Existing version 1 commits remain accepted; an old device or missing field continues to work but does not gain coverage. Malformed, partial, unavailable, failed, missing, duplicate, stale or mixed-boundary evidence stays unknown or a worse gap state. The validated proof must feed both the Collection Report and connection coverage axis. A drained outbox alone is no evidence of coverage.

The collector stores the latest acknowledged receipt in the local outbox (schema v6), outside prunable outbox rows, with the run's order as the server acknowledged it. An acknowledged run without coverage evidence clears the evidence; see "Device receipts" below. Offline status can describe the receipt's measured boundary; doctor compares it with the active owner boundary. The server read model must make the same boundary comparison before showing a connection's reported-collected coverage.

The device verdict (`pdpp-local-collector status`, `terminal_coverage.verdict`, and `lifecycle_state`) is `reported_collected` only when the receipt names the selected release, every store is `collected`, and the run's runtime accounting is clean: durable admission, complete detail, consistent stream evidence, checkpoint eligibility, and zero outstanding debt. It was `covered` before; the name now says whose claim it is. Clean accounting is the same test the server applies before it withholds `reported_collected`. Missing or malformed accounting reads `no_evidence`; a measured gap reads `incomplete`. Open outbox work for the lane (queued, leased or dead-lettered) reads `unadmitted`, because the latest run has not reached a durable terminal commit and the receipt no longer stands for it. So does a read that has not reached its end: a later run was killed, stopped, failed, skipped or limited. `status` then names it in `unfinished_read`. While a run is at work, its own unfinished read does not count.

The server's reported-collected state is a fact about one admitted run, shown with its as-of. Any attempt the server observes from the same or a later run (a state commit, a terminal run record, a durable batch record, an admitted or refused batch, a delivered failure report, a legacy split terminal report) retires it to plain `unknown`, with no cause flag; an observation that names no run counts as the newest started run. See "Run order and commit order" and "Revision fencing" below. Only an attempt the server never hears about leaves the last admitted coverage in place. Every failed run, including one that fails before its scan, leaves an open `connector_child_failure` gap on the device, so the device shows that run as `unadmitted` until a later run that negotiated coverage commits its typed terminal verdict and recovers the gap. A run without negotiated coverage, even a successful one, recovers no gap.

## Reported, not verified

Only coverage the runtime holds evidence for can make a source Healthy. A connector's `collected` claim is shown as the connector's attributed report, never as `complete`. The runtime enumerates none of a local connector's stores, so for a local-device source the claim is the only evidence about the source itself. The runtime can check its own delivery accounting. It cannot check the source.

Normalization. A per-store `collected` claim with clean runtime accounting (bound release, durable admission, complete detail, consistent stream evidence, checkpoint eligibility, zero outstanding debt) becomes per-stream coverage status `reported_collected`. It was `collected`, or `inventory_only` for a metadata-only stream; that distinction is gone, and a metadata-only stream normalizes like any other. Accounting that is not clean stays `partial`. Accounting that is unbound or unknown stays `unknown`. Runtime accounting still overrides a connector `collected`. A claim that contradicts runtime evidence (an open gap or a rejection) stays a problem state, and the report never softens it.

Encoding. The coverage axis enum is a durable wire contract, so it gains no member. A reported-collected source has axis `unknown` plus a cause flag. `LocalCoverageDiagnosticAxis.reportedCollected` becomes `ConnectionCoverageEvidence.unknownReportedCollected`, which becomes a `SourceCoverageComplete` condition with status `unknown`, reason `coverage_reported_collected` and origin `connector`. This state is not counted as needs-attention and creates no maintainer action. Its forward disposition is `complete`: no later run owes anything. Per stream, the collection report entry carries `coverage_condition: "unknown"` and `coverage_reported_collected: true`. The run-order revision fence ("Revision fencing" below) applies to this state as it applied to the old positive. A newer observed event retires it to plain `unknown`, with no cause flag. In the sections below, "proof" and "positive proof" name an eligible v2 terminal run record. What it supports is this state, not `complete`.

Owner view. The rendered verdict pill is grey and reads "Collected, not independently checked". It never reads "Healthy". Statements say: "The connector reports it collected everything. PDP Connect has not independently checked that." Console chips read "Coverage · reported collected". The chip adds no "as of" suffix, because the axis is `unknown`; `coverage_as_of` still names the run. No local source reaches `complete` from a connector report.

Tests. CH is `reference-implementation/test/connection-health.test.ts`, FD is `reference-implementation/test/forward-disposition.test.ts`, RV is `reference-implementation/test/rendered-verdict.test.ts`.

| Rule | Tests |
| --- | --- |
| A report is unknown with a named cause, never complete or healthy; without the cause it stays unmeasured | CH "coverage: a connector-reported collection is unknown with a named cause, never complete or healthy"; CH "coverage: unknown without the reported-collected cause stays unmeasured" |
| A report owes no further run, and does not soften a real gap | FD "reported-collected: unknown coverage carrying a connector report owes no further run"; FD "reported-collected: the flag does not soften a real gap" |
| The pill shows the connector's report, never Healthy, and never masks a gap | RV "tone: connector-reported collection is shown as the connector's report, never Healthy"; RV "tone: a connector report never masks a gap the runtime holds" |

## Collection Profile extension

The canonical Collection Profile is `data-connectors/docs/spec/collection-profile.md`. [Data-connectors PR #541](https://github.com/PDP-Connect/data-connectors/pull/541) specifies, as Section 7.1, the elective store-collection extension, stream store declarations, terminal evidence, and its relationship to detail accounting and checkpoint eligibility. Data-connectors #539 and this PR implement the extension. The owner approves it at merge.

## Store collection extension negotiation

`coverage.version: 1` versions the store evidence payload as an elective extension, negotiated by `RUN_COVERAGE_V1`. The extension applies to base profiles 0.1.0, 0.2.0, and 0.3.0. Declaring the capability never blocks spawn. A runtime that does not support the extension starts the connector, omits `START.run_coverage_version`, and records no store evidence. Using the extension does not make a runtime conformant to a base profile it does not fully implement.

This data-connect runtime requests evidence only when the manifest declares `RUN_COVERAGE_V1`, its base is 0.1.0 or 0.2.0, every requested stream has a non-empty `coverage_stores` inventory, and the effective scope is bound by `collection_scope`. Any stream that declares `coverage_stores` must declare `RUN_COVERAGE_V1`. The reference runtime does not implement the extension; it accepts the capability electively and sends no positive store evidence. Both runtimes refuse base profile 0.3.0 until they implement its mandatory rules in full.

## Profile 0.3.0 refusal

The audit found mandatory 0.3.0 rules that the runtimes do not implement. Every 0.3.0 manifest is therefore refused at reference-runtime registration and before spawn in both runtimes. The feature gaps below are the reason for that version-level refusal; `RUN_COVERAGE_V1` remains an independent elective extension.

| Mandatory feature or obligation | Reference runtime status and gap | Collector runtime status and gap |
| --- | --- | --- |
| `protocol_version: 0.3.0` | `REFUSED-AT-REGISTRATION` and `REFUSED-PRE-SPAWN` (`reference-implementation/server/connector-manifest-validation.ts:194-205`; `reference-implementation/runtime/index.ts:2642-2654`). | `REFUSED-PRE-SPAWN` (`packages/collector-runtime/src/collector-runner.ts:941-948`). |
| `OBSERVATION` capability and message; `diagnostic_descriptors` manifest member | `REFUSED-AT-REGISTRATION` and `REFUSED-PRE-SPAWN`; `OBSERVATION` is not advertised or handled (`reference-implementation/runtime/index.ts:2597-2606, 6482-6497`), and the manifest type has no descriptor member (`reference-implementation/runtime/index.ts:172-176`). | `REFUSED-PRE-SPAWN`; `OBSERVATION` is not advertised (`packages/collector-runtime/src/runtime-capabilities.ts:80-90`), and the profile binder reads profile version, capabilities, stream names, and store inventories, not `diagnostic_descriptors` (`packages/local-collector/bin/pdpp-local-collector.ts:3292-3317`). |
| `DONE.error.basis` and the Section 5.11 diagnosis/recovery-hint gate | `REFUSED-AT-REGISTRATION` and `REFUSED-PRE-SPAWN`; `DONE.error` has no `basis` member in the shared wire type (`packages/connector-protocol/src/connector-runtime-protocol.ts:931-936`). | `REFUSED-PRE-SPAWN`; `DONE.error` has no `basis` member in the shared wire type (`packages/connector-protocol/src/connector-runtime-protocol.ts:931-936`). |
| Section 5.12 diagnostic data stays on the device | `REFUSED-AT-REGISTRATION` and `REFUSED-PRE-SPAWN`; the runtime has no `OBSERVATION` record path (`reference-implementation/runtime/index.ts:2597-2606, 6482-6497`). | `REFUSED-PRE-SPAWN`; the collector advertises no `OBSERVATION` support (`packages/collector-runtime/src/runtime-capabilities.ts:80-90`). |
| `parent_streams` detail accounting and declared `transform_epoch` | `REFUSED-AT-REGISTRATION` and `REFUSED-PRE-SPAWN`; the manifest type has no `transform_epoch`, and `DETAIL_COVERAGE` has no obligation, validator-domain, or epoch members (`reference-implementation/runtime/index.ts:150-169`; `packages/connector-protocol/src/connector-runtime-protocol.ts:503-563`). | `REFUSED-PRE-SPAWN`; the profile binder does not read these accounting declarations, and the runner rejects `DETAIL_GAP` and `DETAIL_COVERAGE` rather than accounting them (`packages/local-collector/bin/pdpp-local-collector.ts:3292-3317`; `packages/collector-runtime/src/collector-runner.ts:1952-1954`). |
| Runtime-sent `START.detail_debts` (required on every 0.3.0 run, including an empty array) | `REFUSED-AT-REGISTRATION` and `REFUSED-PRE-SPAWN`; `START` sends `detail_gaps`, not `detail_debts` (`reference-implementation/runtime/index.ts:3485-3494`; `packages/connector-protocol/src/connector-runtime-protocol.ts:311-348`). | `REFUSED-PRE-SPAWN`; the START type and builder have no `detail_debts` member (`packages/connector-protocol/src/connector-runtime-protocol.ts:311-348`; `packages/collector-runtime/src/collector-runner.ts:2565-2585`). |
| Fully typed portable `DETAIL_GAP_RECOVERED` lifecycle | `REFUSED-AT-REGISTRATION` and `REFUSED-PRE-SPAWN`; the handler accepts partial optional fields and settles a gap claim, not the full portable seal (`reference-implementation/runtime/index.ts:2196-2213, 5950-6025`). | `REFUSED-PRE-SPAWN`; the message is not accounted by the runner, which rejects the related detail accounting messages (`packages/collector-runtime/src/collector-runner.ts:1945-1965`). |
| Complete, empty, unchanged, and gap replacement invalidates earlier hydrated-without-record and `optional_skip_keys` exchanges | `REFUSED-AT-REGISTRATION` and `REFUSED-PRE-SPAWN`; it validates and retains these key sets but has no 0.3.0 replacement lifecycle (`reference-implementation/runtime/index.ts:1986-2020, 4192-4203`). | `REFUSED-PRE-SPAWN`; it rejects `DETAIL_COVERAGE` and has no replacement accounting (`packages/collector-runtime/src/collector-runner.ts:1952-1954`). |

The universal 0.3.0 obligations include supporting `OBSERVATION`, applying the Sections 5.11–5.12 rules when diagnosis is present, and sending `START.detail_debts` on every run. In particular, `START.detail_debts` is not keyed to a manifest feature; both runtimes omit it. The version-level refusal prevents any 0.3.0 run from reaching that non-conformant START.

Section 5.13 names future features and explicitly defines no behavior for them, so it adds no separate runtime obligation to this audit.

## Known defect: 0.2.0 OBSERVATION

Main Section 3.4 requires 0.2.0 runtimes to implement `OBSERVATION` and the mandatory Sections 5.10–5.12 accounting. Both runtimes accept 0.2.0 manifests without implementing those rules. The reference runtime rejects a declared `OBSERVATION` capability because it does not advertise it (`reference-implementation/runtime/index.ts:2596-2601`); the collector runtime also does not advertise or implement it (`packages/collector-runtime/src/runtime-capabilities.ts:75-90`). This defect is tracked by (issue: PDP-Connect/data-connect#579).

## Acceptance and release

Tests must show absent coverage unknown, a valid fully drained proof reported collected (never complete), partial/unavailable/failed not reported collected, malformed rejected or unknown, and old devices still working. Verify connector emitters, collector checkpointing, server validation, and both read models. After data-connectors #539 releases its signed profiles, repin Claude Code 0.3.25, Codex 0.3.16, Google Takeout 0.1.23, iMessage 0.1.22, and Apple Photos 0.1.23. PR #553 keeps the current pins until that release.

## Run order and commit order

The spec gate amended the ordering decision. Two orders exist, and each controls a different thing. This section supersedes "retire by revision comparison only" where the two differ.

| Order | Assigned by | Controls |
| --- | --- | --- |
| Run sequence | the server, at run start, per connection | whether a positive proof is eligible |
| Commit revision | the server, at commit, per connection | the order of server observations and projections, and the as-of |

No wall clock takes part in either.

Placement makes cross-runtime execution impossible for every connection that can hold a positive: shared admission refuses `local_device` runs (`reference-implementation/server/stores/connector-instance-store.ts:1238`), and startup enrollment filters them out (`reference-implementation/server/index.ts:9678`). Terminal collection checks the source kind with the same shared predicate (`reference-implementation/operations/local-device-terminal-collection.ts:456`, called by the v2 path at line 240) and stores an ineligibility reason. The stored reason is not the authority, because earlier terminals carry none and a connection can change source kind after it commits. Device terminal facts count only while the connection is `local_device` now: the run selector rejects runs whose recorded `actor_type` is `local_device`, and the stream-facts fold refuses `local_device` events for any other current source kind (`reference-implementation/server/connector-summary-read-model.ts:1952`). An evidence repair that sees the source kind change clears and replays the fold cache (`reference-implementation/server/connector-summary-evidence-engine.ts:3630`). A fold writes only while the evidence row still records the source kind it started under (`reference-implementation/server/connector-summary-read-model.ts:1466`, `:1578`). The fence compares the evidence row's cached kind, not `connector_instances` directly: a fold begun before an evidence repair records a changed kind cannot publish after that repair. A change made only to `connector_instances` (the boot migrations in `db.ts` and `postgres-storage.ts`) is caught by the next evidence repair, which sees the mismatch and clears and replays the cache. A cache folded under an older fold version is read as unobserved until a replay rebuilds it (`reference-implementation/server/connector-summary-read-model.ts:779`, `:889`); the first replay after a deploy is the maintenance sweep, so every connection reads unknown until it runs. An exact replay of a terminal commit still returns its stored receipt; the receipt grants no coverage. Databases that gained `run_history.scheduler_managed` through the old `ADD COLUMN ... DEFAULT true` migration stamped every spine-written row TRUE, device runs included, so proof eligibility uses `actor_type`, not that flag. A one-time boot repair (`run_history_device_run_provenance_v1`) repairs existing device rows, and the spine writers now write `scheduler_managed` explicitly. Finalizing a device run also clears the flag even when it was still running while the repair passed its page. Device-enrolled `browser_collector` connections remain server-schedulable. Their records and terminal reports are stored, but the device's store claims stay unknown because a server-scheduled run of that same connection has no device run-order marker to retire a positive; cross-runtime retirement for `browser_collector` is a gap.

Sequence issuance. The runtime already contacts the server before it scans: a "starting" heartbeat, the pre-scan drain, and the state read, which names the connection. None of these can carry the issuance. The heartbeat is a best-effort liveness signal that names no run, and the state read is a GET, which must stay free of side effects. The runtime therefore makes one new idempotent call at the same point, after the state read and before the scan: `POST .../source-instances/{source}/run-starts` with the run id. The server resolves the authenticated device, source and connection the same way as the terminal route. In one transaction that holds the connection row lock, it increments `connector_instances.run_sequence_issued` and stores `(connector_instance_id, run_id) -> (run_sequence, storage_epoch, device_id, source_instance_id)` in `collection_run_sequences`. An exact replay of the same run id from the same device and source returns the stored sequence (200). The same run id from another device or source is `409 run_start_conflict`. The runtime keeps the run id it registered and uses it for the run's terminal record. A server without the route (404), or a failed call, leaves the run without a sequence. The run still collects and commits its terminal record, but that record can never be an eligible positive proof.

Run-start registration alone is not a coverage observation and does not retire the current proof. If a registered run crashes before a terminal record or ingested batch reaches the server, the earlier proof remains current with its original as-of. This is an accepted limit.

Multiple collectors. The sequence is connection-scoped and fenced by construction: the connection row lock serializes issuance, so two devices or runtimes that collect one connection get distinct sequences in start order. Several collectors per connection are therefore allowed. The proof of the most recently started run that the server has heard from is the only one that can be current.

Observed maximum. Every observation that takes a commit revision (see the table below) also updates a run-order marker on `connector_instances`, in the same transaction, after the revision `UPDATE` has locked the row: `run_order_sequence`, `run_order_event`, `run_order_run_id`, `run_order_revision`. An observation that names a run with a sequence in the current storage epoch has that sequence. An observation that names no such run is attributed to the newest issued sequence (`run_sequence_issued`) with no run id. Record batches, refused batches and state commits name no run, so they are always attributed this way; a failure report or terminal record of an unknown run is too. Attribution can retire a proof but never establish one. If the observation's sequence is greater than or equal to `run_order_sequence`, the marker moves to it: sequence, event, attributed run id (or NULL) and revision. A lower sequence leaves the marker unchanged. The observation still takes its commit revision and is stored as history.

Eligibility. A positive proof is a v2 terminal run record. It is current only when all of these hold:

- the marker event is `terminal_run` and the marker run id is the proof run;
- the proof's commit revision equals `run_order_revision`;
- the proof's run sequence equals `run_order_sequence`;
- the proof's storage epoch equals the connection's current `storage_epoch`;
- the existing checks pass: one release digest, the boundary and manifest snapshot, and no newer settled device run without a revision.

So an old run's proof that reaches the server after a newer run's terminal record (an outbox delay or retry) takes the next commit revision and is stored, but its sequence is below the marker, so it stays a historical fact with its as-of and never becomes current. A run without a server-issued sequence never matches the marker.

Replay. An exact replay of a run's terminal record returns the stored receipt and moves neither the sequence nor the revision. A conflicting duplicate fails with `409` and writes nothing. The HTTP route resolves the receipt before it validates the request against the current manifest inventory, so an authorized exact replay still gets its receipt after an inventory change. It keeps the full device, source and connection binding: the route authorizes the device and resolves the source and connection before the lookup, and the stored receipt must match every binding field.

Crash after ingest. A durable record is an observation attributed to the newest issued sequence. The run that ingested it registered its sequence before its scan, so the record moves the marker to that sequence and retires an earlier positive, even if the run dies before its terminal record. Repeated authorized refused batches can keep coverage unknown. That is accepted: a false positive is never kept to resist it.

Restore incarnation. The repository has no automatic restore detection. Its restore concept is the storage epoch: `connector_instance_config_current.storage_epoch` is documented as "bumped on backup restore / re-import", but no code bumps it, and only connections with a config pointer have one. The coverage order binds to that concept rather than a parallel one. `connector_instances.storage_epoch` (default 1) is the connection's storage epoch, and one restore step, `beginStorageEpochAfterRestore` (`reference-implementation/scripts/mark-storage-restored.ts`), increments it and `connector_instance_config_current.storage_epoch` for every row in one transaction. Issuance rows and terminal records carry the epoch they were committed in. After the step, every positive proof from before it fails the epoch check and reads unknown until a run issued in the new epoch commits an eligible terminal record. A sequence issued before the restore resolves to no run in the new epoch, so its observations are attributed to the newest issued sequence and cannot establish a proof. The declared restore path is: restore the database, run the step, then start the server. A restore without the step, such as a reverted virtual-machine snapshot, is not detected. A restored older proof can then read as current again. The server cannot detect that path, and this note discloses it as a deployment limitation, as Core restore safety requires.

Device receipts. The device stores, with each acknowledged terminal receipt, the run id, the run sequence and storage epoch the server acknowledged, and the commit revision. It replaces the stored receipt only with an acknowledgement for a later run: a higher (storage epoch, run sequence), or any acknowledgement when the stored receipt has no sequence. An older run's late acknowledgement leaves a newer receipt in place. An acknowledgement without a sequence clears the evidence but keeps the stored order. `pdpp-local-collector status` shows the receipt's as-of, and its verdict is `reported_collected` only for a receipt with a sequence and a revision. Outbox schema v6 adds the columns; a v5 receipt has none of them and reads `no_evidence` until the next acknowledged run.

Tests. `A` is `reference-implementation/test/local-device-coverage-revision-atomicity.test.ts` (SQLite and PostgreSQL), `J` is `local-device-coverage-journey.test.ts`, `O` is `packages/collector-runtime/src/local-device-outbox.test.ts`, `L` is `packages/local-collector/test/runner.test.ts`.

| Rule | Tests |
| --- | --- |
| Delayed older proof stays history | A "run order: an older run's proof that arrives after a newer run's terminal record stays history"; J "J5" |
| No issued sequence, no eligible proof | A "run order: a run with no issued sequence never produces an eligible proof" |
| Second collector | A "run order: a second collector on one connection is ordered by run start, not by commit"; A "run start: the route issues a connection-scoped sequence and an exact replay returns it" |
| Replay and conflicting duplicate | A "replay: an exact terminal replay after an inventory change gets its receipt; a conflicting duplicate fails atomically" |
| Restore incarnation | A "restore: the restore step makes a restored proof unknown until a new eligible terminal" |
| Ingest before a crash | A "crash after ingest: a later run's durable records retire an earlier positive without its terminal"; J "J6" (kills the runner process) |
| Device receipt order and as-of | O "an older run's late ACK does not replace a newer run's receipt", "an ACK without a run sequence clears the evidence and keeps the stored order", "a v5 outbox upgrades to v6 and keeps its receipt readable without an as-of"; L "a receipt without a run sequence is no evidence, and an older run's late ACK does not replace a newer receipt" |
| Contract | A "contract: owner diagnostics and connector detail validate against @pdpp/reference-contract" |

## Run provenance

`run_history.actor_type` records the `actor_type` of the run's terminal spine event. Both device terminal writers set it to `local_device` (`reference-implementation/server/stores/terminal-run-commit-store.ts:137` and `reference-implementation/operations/local-device-terminal-collection.ts:404`, through `LOCAL_DEVICE_ACTOR_TYPE`), and no server run uses that value. The stream-facts fold already decides by the same field, so the fold and the run selector now read one fact. The column is additive and nullable. SQLite adds it with `addColumnIfMissing` after the `run_history` rename and rebuild migrations (`reference-implementation/server/db.ts:6683`); Postgres uses `ADD COLUMN IF NOT EXISTS` at the same point (`reference-implementation/server/postgres-storage.ts:3966`). Both also create it in the fresh-install table.

Writers. `run-history-writer.ts` copies the terminal event's `actor_type` in the same statement that finalizes the row, and in the fallback insert for a terminal event with no started row. It adds no query. A running row is NULL until its terminal event. A duplicate terminal event for a finalized run changes nothing, so the first terminal event decides. The scheduler's own append (`insert-run-history.sql` on SQLite, `appendRunHistory` in `scheduler-store.ts` on Postgres) writes `runtime`: it is the only `run_history` writer that does not start from a spine event, and it records a server run by construction (skipped runs and runs that failed before they started). On a conflict it keeps the value the spine event already set and fills only a NULL. The legacy `scheduler_run_history` merges in `db.ts` and `postgres-storage.ts` run before the column exists, so the backfill covers their rows.

Backfill. A row finalized before the column reads NULL. `run-history-actor-backfill.ts` fills it, matched on `(run_id, connector_instance_id)` (a run id is not unique across connections): from the actor of the run's earliest terminal event by `event_seq`, across all five terminal types on both backends (on Postgres the `run.browser_surface_failed` event is probed apart from the indexed four and the lower `event_seq` wins); or, when the run has no spine event at all, with `runtime`. The second rule rests on construction: a device run always produces spine events, because its `run_history` row is written from them, so a row with none can only come from the scheduler's own append (4,971 skipped and 17 failed rows in production). `scheduler_managed` is not that proof: its column default is true, and every production row carries it, including 13,351 rows of device runs. A spine event with a NULL `connector_instance_id` blocks the `runtime` rule, so an ambiguous row stays NULL. The pass runs once at boot, next to the run-history row backfill, and does not block the listener. Each round selects the next 200 terminal rows with NULL `actor_type` after the last id and fills them with one short statement over that id range. It keeps no transaction open between rounds, takes row locks only on the rows it updates, and skips `running` rows (a live finalize needs `status = 'running'`, so the two writers never meet on a row). It is idempotent: a filled row no longer matches, so a second pass reads and writes nothing. After a pass every terminal row is filled except a row whose run has spine events but no terminal one; the backfill does not guess for it and leaves it NULL (the selector fails closed), and the next boot looks at it again. A pass is O(`run_history`) rows, with indexed probes of `spine_events` per row, so millions of spine events add index depth, not scan work. Measured on 100 thousand rows and 450 thousand spine events (Postgres 16): 2.5 s for the pass, 47 ms and 0 rows written for a second pass; not measured at millions of events. A pass stops after 1000 rounds (200 thousand rows) and the next boot continues. The run-history row backfill (`run-history-backfill-stage.ts`) sets the column on the rows it inserts, from the same window it folds. A row finalized by an older server during a rolling deploy stays NULL until the next boot. After a deploy, rows written before it read as no evidence until the boot pass finishes (seconds at 44 thousand rows).

Selector rule (`isDeviceTerminalRun`, `ref-control.ts:2935`). A run is coverage evidence only if its provenance is not a device's:

| `actor_type` | Meaning | Coverage evidence |
|---|---|---|
| `local_device` | a device terminal commit | never |
| any other value (for example `runtime`) | a server run | yes |
| NULL, nonterminal | a device run is recorded only at its terminal commit | yes |
| NULL, settled | unknown: not yet backfilled, or spine events with no terminal one | no (fails closed) |

`scheduler_managed` plays no part: it is true for device rows too.

Source kind is applied before this point: a local-device connection quarantines runs that are not its own scheduler-managed runs, and its Collection Report skips run facts. So a device run is never run-history coverage evidence, and the fold credits it only while the connection is `local_device`. After the backfill, NULL remains only for a settled row whose run has spine events but no terminal one; such a row, if it is the newest run of a non-device connection, reads as no evidence. Tests: `reference-implementation/test/run-history-actor-provenance.test.ts` (migration, writer, backfill, selector, both backends) and the `provenance:` cases in ATOM (a pre-revision device terminal, and a NULL-provenance row, on a `browser_collector` connection). The old tests on a revision stamp or the stored marker are removed from the selector: every device terminal commit sets `actor_type`, so they identify no run the provenance does not, and a device terminal stored before either existed is exactly the case they missed.

## Revision fencing (replaces the wall-clock stale-proof rule)

The spec gate replaced the server's wall-clock rule (MAX `connector_state.updated_at` compared with the proof instant) with a monotonic per-connection revision. Equal timestamps do not identify a transaction, and a skewed clock can order a later commit before an earlier one. The revision follows the Core restore-safety fencing principle. Since the amended decision, the revision orders observations and projections, and run order decides eligibility (see "Run order and commit order").

Events that get a revision. The server assigns the next revision inside the transaction that persists each event it can observe for an authorized connection. The event and its revision commit together or not at all:

| Event | Kind | Transaction it shares |
| --- | --- | --- |
| Owner-scoped state write that touches a non-`$` stream | `state_commit` | the state write (connector-state store, PUT state route) |
| Terminal run commit (v1 or v2), with its own state delta | `terminal_run` | the terminal event, its state rows and run record (terminal-run-commit store) |
| Device batch record made durable | `batch_record` | that record's write and its durable-prefix advance (device ingest, `advance*DeviceIngestPrefix`) |
| Device batch accepted | `batch_accepted` | the `processing` to `accepted` transition, which is the replay decision (`completeProcessingBatch`) |
| Device batch refused after authorization (4xx, or a 503 after a received attempt) | `batch_rejected` | its own transaction; the revision is the refusal's only durable effect |
| Failure report (`connector_child_failure` or `policy_budget` gap) | `failure_report` | the gap upsert (`upsertPendingGap` with `collectionRevision`) |
| Legacy split `terminal-collection` report | `legacy_terminal` | its run event and run record (`commitLegacyTerminalCollection`) |

Server-owned `$` scope rows, heartbeats, gap recoveries, grant-scoped state, and replays of an accepted batch or a stored terminal response get no revision. They neither establish nor retire proof.

Atomicity. No event commits without its revision, and no revision is allocated in a separate transaction before or after its event:

- SQLite. Each event runs in one `BEGIN IMMEDIATE` transaction (the record write, `completeProcessingBatch`, the gap upsert, the terminal commits). The revision `UPDATE ... RETURNING` runs inside it. The write lock serializes events per database, so revisions follow commit order.
- Postgres. Each event runs in one `withPostgresTransaction` and locks the `connector_instances` row before the batch outcome or gap row. `completeProcessingBatch` and the gap upsert take the lock with the revision `UPDATE` as their first statement. A device record transaction already holds it from its admission check (`FOR UPDATE`). Terminal commits take the connector-instance advisory lock, then the row. Concurrent events for a connection therefore serialize on the row, and revisions follow commit order.
- Failure. If the revision cannot be recorded (no connection row, an unreadable stored revision, or a storage error), the store throws and the event rolls back. A device record or acceptance is not stored, a failure report stores no gap, a terminal commit (v2, v1 or legacy split) stores no run, event or state, and a state commit stores no state. A refusal whose revision cannot be recorded is answered `503 device_ingest_retryable`, not with the refusal, so the device retries rather than trusting an answer the server cannot order. No catch turns an unrecorded revision into success. The one write without a revision is a state commit for a connector-keyed legacy caller whose connection row does not exist yet; it has no projection to retire.
- Stored value. The schema does not keep the revision readable: both backends accept a negative value, and SQLite's INTEGER affinity also keeps text and reals. The advance `UPDATE` therefore matches only a stored non-negative integer whose successor is still a safe integer (SQLite also checks `typeof(...) = 'integer'`). Any other stored value matches no row and the event throws, so the server never increments a value it cannot order by.
- Replay. A legacy split report's event id is its run's. The commit reads the stored event under the same lock before it allocates. An identical retry (same connection and facts) is answered `200 {ok: true}` with no revision, so it retires nothing; a different report for the same run is `409 terminal_collection_conflict` and writes nothing. A replayed v2 terminal response also allocates no revision.

Each durable batch record takes its own revision, so a crash after any record commits, before the acceptance, leaves the earlier proof retired. A terminal commit that lands between two records of a batch is retired by the next record.

Storage. `connector_instances` holds the high-water mark: `collection_revision` (0 before any event), `collection_revision_event`, `collection_revision_run_id`, and `collection_revision_at` (wall-clock, display only). `connector_state.collection_revision` records the revision of the commit that last wrote each row; the projection no longer reads it. The terminal run event, and so `run_history.facts_json`, carries `collection_revision`, for v2, v1 and legacy split reports. SQLite adds the columns with `addColumnIfMissing`; Postgres uses `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`. Rows that predate the migration read 0 or NULL and fail closed until the next event.

Proof binding. A proof is a v2 terminal run record at revision R, with the run sequence and storage epoch of its run; its own state rows carry R. The projection reads the run-order marker, the run it names, the connection's storage epoch, the declared scope, the manifest generation and (for a terminal-run high-water mark) the connector manifest in one statement (the manifest only when the marker is a terminal run), so the proof payload, its fence and the boundary it is judged against come from one snapshot. The rest of the projection reads the scope, the generation and the manifest separately. A positive needs all three to equal the snapshot's; a scope or manifest change that lands between the reads makes the coverage unknown rather than a positive composed from two moments. A retired `coverage_diagnostics` snapshot from an older device is accepted but grants no coverage credit, at any revision, so no fence is bound to it. It names no run and no release digest, so it cannot back a report "as of" anything, and the projection shows unknown for it.

Retirement. A proof is current only when it is the run-order marker: the marker event is `terminal_run`, its run id is the proof run, the proof's revision equals `run_order_revision`, its run sequence equals `run_order_sequence`, and its storage epoch is the connection's current one. The server reads the proof run by that run id, not by the newest `completed_at`. An observation of the same or a later run moves the marker and retires the proof to unknown. An observation of an older run takes the next revision but leaves the marker, so a delayed older proof or report stays history. A legacy split report names its run: an older run's report is history, and a report of an unregistered run counts as the newest started run and retires the proof. No wall clock takes part.

Fail closed. Coverage is unknown when the run-order marker, the proof revision, its run sequence or its storage epoch is missing, NULL, not a safe integer, or unequal; when the marker event or run id differs from the proof; when the run had no issued sequence; when the proof does not name exactly one release digest; or when the revision read fails. A proof is also unknown when the newest settled device run is a different run that carries no revision (a pre-migration row), because its order against the proof is ambiguous.

Terminal record for every successful run. A runtime that implements this profile version commits a terminal run record for every run whose DONE succeeded, even when coverage was not negotiated and no STATE changed. Without coverage evidence it sends a version 2 commit with empty `terminal_facts`, carrying the run's STATE delta. The server stores unknown inventory for it, and the device clears its receipt (`no_evidence`). A server that names no connection on its state read cannot bind a terminal record, so against such a server the runtime keeps the plain state checkpoint.

As-of. Every owner projection that can show a reported-collected local state carries `coverage_as_of`: run id, release digest, run sequence, collection revision, and commit time. That is the connector summary (list), the connector detail, the owner connection diagnostics (`health.axes` and `rendered_verdict`), and the connection health embedded in each (`connection_health.coverage_as_of`, `health.coverage_as_of`), which equals the top-level value. All of them read the same summary projection. The reported-collected chip adds no "as of" suffix, because its axis is `unknown`; a `complete` axis would read "complete as of <time>", and no local source reaches it from a connector report. Only a v2 terminal proof that the fence admits has an as-of, and every stream condition the proof supports is dated by that proof run: the as-of is present whenever at least one stream condition is not unknown or reported collected, including a selected-stream subset proof and a bounded proof where one stream lost its `scoped` assertion. Each stream's `evidence_as_of` is the proof run's time, not the time of a later-arriving older run's terminal. A local-device connection is never promoted to complete by its streams without an as-of; a proof that supports no stream names no run.

Contract. `@pdpp/reference-contract` is vendored as `reference-implementation/vendor/pdpp-reference-contract-0.1.0.tgz`, compiled from `packages/reference-contract` at PDP-Connect/pdpp main merge commit `99b06a77cbc7129c3fe97c0450a830f2a023e6ea` for PR #454 (see `reference-implementation/vendor/README.md`); the package bytes are unchanged by the merge. The vendored contract lists `coverage_as_of` (required, at the top level and in `health`) on the owner connection diagnostics response, and optional `run_sequence` (integer or null), `collection_revision` and `storage_epoch` on the terminal-run receipt. The run-start route has no contract entry, like the other local-collector routes (`terminal-collection`, `local-collector-gaps`). `test/local-device-coverage-revision-atomicity.test.ts` validates owner diagnostics and fresh, replayed, failed-START and legacy terminal receipts exactly as the server sends them; no member is removed before validation. Its connector detail check still ignores the known `streams` name mismatch (`STREAM_NAME_PATH`).

Device diagnostics. The device-exporter diagnostics no longer carry `local_collector_coverage` (PR #553 retires the raw `coverage_diagnostics` inventory), so the owner summary's `coverage_as_of` is the only coverage claim.

Limits. The server cannot order an attempt it never hears about. Examples are a run refused before authorization, a device that goes offline before it delivers its failure barrier, and a runner that predates this version and sends neither state nor records. A run start is not an observation either: a run that dies after it registers, before it sends anything the server records, leaves the proof in place. That includes a run whose record batches are all exact replays of batches the server already admitted, because an idempotent replay takes no revision. A restore without the restore step is not detected (see "Restore incarnation"). In those cases the projection keeps the last admitted proof, labelled with its as-of. The device keeps its stricter local verdict. There is no heartbeat or lease machinery.

## Collection Profile trim: moved text, dropped text, rule-to-failure-to-test

Non-normative. This section supports data-connectors PR #541, which trims
`docs/spec/collection-profile.md` (Sections 3.2, 3.4, 5.1, 7.1.2 to 7.1.4,
6.2 item 14, and 8). It records what left the profile and why. The table gives
the failure behind each MUST that remains, and the test that proves it.

Test labels used below:

- ATOM: `reference-implementation/test/local-device-coverage-revision-atomicity.test.ts`
- JOUR: `reference-implementation/test/local-device-coverage-journey.test.ts`
- STALE: `reference-implementation/test/local-device-coverage-stale-proof.test.ts`
- PROJ: `reference-implementation/test/local-device-terminal-coverage-projection.test.ts`
- OP: `reference-implementation/test/local-device-terminal-run-commit-operation.test.ts`
- RESTART: `reference-implementation/test/terminal-run-commit-collector-restart.test.ts`
- STATE-PG: `reference-implementation/test/local-device-coverage-state-commit-postgres.test.ts`
- RUNNER: `packages/collector-runtime/src/collector-runner.test.ts`
- CAP: `packages/collector-runtime/src/runtime-capabilities.test.ts`
- PROTO: `packages/connector-protocol/src/connector-runtime-protocol.test.ts`
- SEV: `reference-implementation/test/detail-coverage-shortfall-severity.test.ts`
- OUTBOX: `packages/collector-runtime/src/local-device-outbox.test.ts`
- LC: `packages/local-collector/test/runner.test.ts`
- LCP: `packages/local-collector/test/collection-profiles.test.ts` (the 7.1.1 profile and request tests)
- CONSOLE: `apps/console/src/app/(console)/lib/connection-evidence.test.ts`
- DC: data-connectors `schemas/connector-manifest.schema.test.mjs`. These are
  text pins. They show that the profile says the rule, not that an
  implementation obeys it.

### Moved from the profile

Each item below was in #541's text and is now in the section named. Two items
were not in this note before, and they are added here.

- Revision events and their transactions: "Events that get a revision".
- Sequence issuance, the run-order marker, and the observed maximum:
  "Sequence issuance" and "Observed maximum".
- Commit order does not decide eligibility: "Run order and commit order".
- Runs from several devices ordered by start: "Multiple collectors".
- Exact replay resolves the stored receipt before it validates mutable state:
  "Replay".
- Restore incarnation and the storage epoch: "Restore incarnation".
- Attempts the server never observes, runs that die after registering, and
  the absence of a heartbeat or lease: "Limits".
- A runtime from before this version sends no terminal record, so an earlier
  proof stays current: "Terminal record for every successful run" and "Limits".
- Added here. The server resolves the release pair only after it authorizes
  the source instance, and it binds the claim to that instance's current
  binding generation. A connector-id-only manifest lookup, with no artifact
  pin, an unregistered digest, or a digest paired with another manifest
  fingerprint, never establishes a reported-collected state. If the release pair or its
  instance binding is missing or does not match, the result is unknown.
- Added here. The runtime retains the validated assertion separately from the
  derived verdict and from the evidence behind that verdict.

### Dropped from the profile

- "This section defines no client-visible PDPP Core response member." It is a
  scope statement with no failure behind it.
- "A runtime MAY request a separate run containing only instrumented streams."
  It is a permission. The rule that matters, that a connection-wide verdict
  does not cover uninstrumented streams, is kept.
- The former `run_coverage` manifest key is removed. The runtime derives START
  negotiation from `RUN_COVERAGE_V1`, the supported base profile, and each
  requested stream's store inventory.
- "Checkpoint eligibility MUST remain governed by Sections 5.6 and 5.8." It
  restates the downgrade rule.
- "Connector package patch versions alone MUST NOT establish wire
  compatibility" and "Deployment MUST be runtime-first." Base Section 8 already
  says that profile versions are independent of connector versions and that
  rollout is runtime-first.
- "Adding this optional feature to an already published profile requires a
  minor profile version." Section 1 puts `coverage.version: 1` in a separate
  extension, which applies to base profiles 0.1.0, 0.2.0, and 0.3.0.
- "It also defines optional version 1 terminal store collection evidence ...
  the linked schemas do not yet establish support." Section 1 already says the
  linked schemas do not establish support for the version.
- Folded into the rules that carry the same failure: "Emission is provisional
  until durable admission" (into the durable-admission and rejected-effect
  MUSTs), "Dispositions MAY include ..." (into the `collected` status),
  "Runtime evidence that contradicts `collected` MUST take precedence" (into
  the connector-assertion MUST), "Failure of a complete-data claim MUST NOT ...
  gap debt" (into the checkpoint-downgrade MUST), and "Positive coverage
  applies only to the validated targets, source account, boundary, and release"
  (into the retained-bindings MUST in 7.1.4).

### Rule, failure, test

| § | MUST (trimmed profile) | Failure it prevents | Test |
| --- | --- | --- | --- |
| 7.1.1 | An identifier MUST NOT contain a credential or device-specific path. | A credential or device path is published in a signed manifest. | none (gap) |
| 7.1.1 | The manifest MUST state each store's obligation, content or metadata only. | Metadata-only inventory reads as completeness of content. | OP: "proven empty content is a reported-collected claim whether or not the stream is metadata-only" |
| 7.1.1 | A runtime MUST NOT derive store coverage for a stream with no `coverage_stores`. | An undeclared store reads as reported collected. | OP: "the terminal endpoint rejects a store outside the registered inventory" |
| 7.1.1 | A change to a store's obligation MUST change the manifest revision. | A proof for the old obligation survives the change. | PROJ: "catalog obligation changes invalidate proof when the binding generation advances" |
| 7.1.1 | A runtime MUST request evidence only when the manifest declares elective `RUN_COVERAGE_V1`, its base profile is supported, every requested stream has a non-empty `coverage_stores` inventory, and `collection_scope` binds the effective scope. | Evidence is requested without opt-in, under an unsupported base, for a stream without inventory, or for an unbound scope. | LCP: "a 0.2.0 profile with RUN_COVERAGE_V1 and inventories requests store evidence"; LCP: "a 0.1.0 profile with RUN_COVERAGE_V1 and inventories requests store evidence"; LCP: "RUN_COVERAGE_V1 without a requested stream inventory does not request evidence"; LCP: "a manifest without RUN_COVERAGE_V1 requests no store evidence"; RUNNER: "runCollectorConnector requests no coverage when START restricts a stream to named resources" |
| 7.1.1 | A runtime MUST NOT block spawn solely because a connector declares elective `RUN_COVERAGE_V1`; without extension support it MUST omit `START.run_coverage_version` and record no store evidence. | An optional extension blocks connectors that can run without it, or an unsupported runtime records evidence it cannot accept. | SEV: "reference runtime starts RUN_COVERAGE_V1 electively without requesting or recording store evidence"; RUNNER: "runCollectorConnector starts a RUN_COVERAGE_V1 connector when this run requests no evidence"; CAP: "a declared RUN_COVERAGE_V1 places on runtimes with or without the extension"; PROTO: "RUN_COVERAGE_V1 is known and elective" |
| 7.1.1 | A manifest that declares `coverage_stores` MUST declare `RUN_COVERAGE_V1`; runtimes MUST refuse the mismatch at registration or before spawn. | Store obligations have no negotiated evidence contract. | connector-manifest-validation: "validateConnectorManifest refuses coverage_stores without RUN_COVERAGE_V1 at registration"; RUNNER: "runCollectorConnector refuses coverage_stores without RUN_COVERAGE_V1 before spawn" |
| 7.1.5 | Runtime accounting MUST override `DONE.coverage`; incomplete or unevaluable base accounting MUST NOT produce a positive store status. | A connector's collected claim hides a skip, detail gap, or accounting the runtime cannot assess. | RUNNER: "runCollectorConnector lets SKIP_RESULT defeat a collected DONE assertion"; RUNNER: "runCollectorConnector records no 0.2.0 positive when it cannot account for DETAIL_GAP" and "... DETAIL_COVERAGE" |
| 7.1.1 | When START omits `run_coverage_version`, a connector MUST omit `DONE.coverage`. | Coverage that was not requested is trusted. | JOUR: "A: without START coverage negotiation, a successful run supplies no positive coverage"; RUNNER: "a connector that does not request coverage cannot submit a positive DONE verdict" |
| 7.1.1 | If version 1 was requested and a successful DONE omits `coverage` (including from producers that predate the field), the runtime MUST treat the stores as unknown and MUST NOT keep an earlier positive. | An omission is read as "not supported", and the older proof stays current. | RUNNER: "successful DONE without coverage retires earlier proof with STATE" and "... without STATE"; PROJ: "legacy terminal commit without v2 proof stays unknown" |
| 7.1.1 | Negotiating this evidence MUST NOT disable or weaken detail accounting, diagnosis, or checkpoint rules. | Opting into coverage skips the accounting that protects data. | RUNNER: "runCollectorConnector lets SKIP_RESULT defeat a collected DONE assertion"; OP: "checkpoint eligibility ${eligible} governs state advancement with accounted debt" |
| 7.1.1 | A runtime that requests version 1 MUST supply a non-empty `collection_scope`. | A proof with no scope binds to nothing. | RUNNER: "buildCollectorStartMessage refuses a version 1 request without a collection scope" (the runner builds START before spawn) |
| 7.1.1 | The connector MUST echo `collection_scope` without modification. | Coverage is claimed for a different scope. | RUNNER: "runCollectorConnector rejects a DONE coverage scope echo that differs from actual START scope" |
| 7.1.1 | The runtime MUST bind the string to the run's normalized targets, collection mode, boundary, and source-root restrictions. | A proof for one boundary is replayed for another. | PROJ: "v2 terminal proof for an old collection scope cannot cover the current scope" |
| 7.1.1 | The echoed string MUST NOT confer authorization. | A connector string widens access. | none, by nature: no code reads the echo except the equality check of the "MUST echo" row; `validateRunCoverageVerdict` returns START's own string, and server record admission (`validateAttemptRecords`) does not read it |
| 7.1.1 | `unscoped` MUST NOT remove a restriction in `START.scope` or the authority bindings. | A run escapes its scope and still claims coverage. | RUNNER: "runCollectorConnector requests no coverage when START restricts a stream to named resources" and "runCollectorConnector rejects coverage sent for a START restricted to named resources" |
| 7.1.2 | A failed DONE MUST NOT contain `coverage`. | A failed run's claims are trusted. | PROJ: "a newer failed run cannot retain an earlier v2 reported-collected verdict" (projection side only; the DONE side is untested) |
| 7.1.2 | The coverage object's shape: `version`, `collection_scope`, `streams`, the stream and store fields, and the status enum. | Malformed coverage reaches the projection. | RUNNER: "runCollectorConnector rejects malformed DONE coverage: ${label}" and "runCollectorConnector rejects ${versionLabel} DONE coverage versions" |
| 7.1.2 | Stream entries MUST equal the requested set, and each stream's stores MUST equal its manifest inventory, with no duplicates or extras. | Missing or extra streams or stores read as reported collected. | RUNNER: "runCollectorConnector rejects missing and extra DONE coverage streams"; OP: "v2 claims with an extra store outside the registered inventory are rejected"; OP: "v2 normalization rejects duplicate streams and duplicate stores" |
| 7.1.2 | A connector MUST omit the whole object when a requested stream has no declared inventory. | A stream with no inventory claims coverage. | none direct (gap) |
| 7.1.2 | A connector MUST report `collected` only after enumeration closes and every in-scope candidate has a disposition. | A complete claim with candidates still open. | RUNNER: "runCollectorConnector withholds collected coverage after an HTTP receipt rejects a record" |
| 7.1.2 | A connector MUST report `partial` when an in-scope candidate, field, item, or payload is skipped, deferred, unsupported, or pending. | Skipped items read as complete. | RUNNER: "runCollectorConnector lets SKIP_RESULT defeat a collected DONE assertion" |
| 7.1.2 | A connector MUST report `unavailable` when it could not access the store before enumeration began. | An inaccessible store reads as partial or complete. | PROJ: "an unavailable store verdict never projects complete on list or detail" |
| 7.1.2 | A connector MUST report `failed` when enumeration or classification began and did not finish. | An unfinished enumeration reads as collected. | PROJ: "local-device v2 ${status} verdict never projects as covered or reported collected" |
| 7.1.2 | Absence of records or a file-read failure MUST NOT by itself establish proven emptiness. | A missing store reads as empty and complete. | none (gap) |
| 7.1.2 | `scoped: true` MUST NOT assert binding enforcement under Section 3.3.9. | Enumeration honesty is read as enforcement. | none (gap) |
| 7.1.2 | The runtime MUST derive accepted coverage from the assertions and its observable accounting. | Connector claims are accepted as proof. | OP: "connector collected assertions cannot override runtime accounting or absent admission" |
| 7.1.2 | The runtime MUST reconcile DETAIL_COVERAGE, STREAM_EVIDENCE, durable admission, and outstanding debt for the same obligations. | A store is complete while its detail or debt says otherwise. | PROJ: "runtime ${field} contradiction prevents both owner projections claiming complete" |
| 7.1.2 | The runtime MUST downgrade a `collected` assertion when it observes a skip, an inconsistency, a rejected effect, unresolved debt, or a withheld checkpoint. | A complete claim survives runtime evidence. | RUNNER: "runCollectorConnector lets SKIP_RESULT defeat a collected DONE assertion"; RUNNER: "runCollectorConnector withholds collected coverage after an HTTP receipt rejects a record" |
| 7.1.2 | The connector's assertion MUST NOT override runtime evidence. | Same as above. | OP: "connector collected assertions cannot override runtime accounting or absent admission" |
| 7.1.2 | The downgrade MUST NOT by itself make an otherwise eligible checkpoint ineligible. | A coverage downgrade stalls checkpoint progress. | OP: "checkpoint eligibility ${eligible} governs state advancement with accounted debt" |
| 7.1.2 | `DONE.coverage` MUST NOT authorize STATE advancement, a materialization receipt, debt settlement, or a substitute for accounting. | STATE advances, or debt settles, on a coverage claim. | partial: OP "connector collected assertions cannot override runtime accounting or absent admission" (no direct test that a collected DONE alone leaves STATE unchanged) |
| 7.1.2 | Before it records positive coverage, the runtime MUST validate the version, boundary echo, stream set, inventories, statuses, and bindings. | Unvalidated coverage is recorded as positive. | PROJ: "malformed persisted v2 store inventory never projects as covered or reported collected"; OP: "version 2 terminal coverage validates named stores against the manifest" |
| 7.1.2 | Missing, unsupported, or malformed coverage MUST NOT establish positive coverage. The runtime MAY fail the exchange; otherwise it MUST record unknown or a worse result. | A malformed claim keeps a proof positive. | PROJ: "legacy terminal commit without v2 proof stays unknown" |
| 7.1.2 | A runtime MUST NOT treat a transport acknowledgment as durable admission. | Records lost after a transport ack count as admitted. | JOUR: "B2: a server-rejected record stays unadmitted, moves no cursor, and leaves the lane not reported collected" (partial: the record was rejected, not only acknowledged) |
| 7.1.2 | A rejected in-scope effect, unresolved debt, missing accounting, or withheld checkpoint MUST prevent positive coverage for that obligation. | A reported-collected state over a rejected record. | RUNNER: "runCollectorConnector withholds collected coverage after an HTTP receipt rejects a record"; JOUR: "J3: a run that fails before its scan leaves the lane not reported collected; the server keeps run A's report until a later run recovers the gap" |
| 7.1.2 | A positive's artifact digest and manifest fingerprint MUST match a release pair that the runtime or server has verified. | An unverified or mismatched release certifies code. | OP: "a v2 claim cannot pair a registered digest with another manifest fingerprint"; OP: "terminal coverage requires the release registered for the authorized connector instance" |
| 7.1.2 | An unregistered digest, or a digest with a different fingerprint, MUST NOT establish positive coverage. | Same as above. | OP: "the terminal endpoint keeps an unregistered digest unknown"; OP: "unregistered well-formed artifact digests remain unknown" |
| 7.1.2 | After a negotiated success, an omitted `DONE.coverage` is a new terminal result: the runtime MUST retire earlier positives for the connection and release, and MUST record the stores as unknown, with or without STATE. | A silent omission keeps the old proof current. | PROJ: "successful empty v2 terminal replacement retires earlier proof with state" and "... without state"; STALE: "journey: a later unnegotiated run with no STATE commits a terminal record that retires the proof"; JOUR: "U: after a reported-collected run, an unnegotiated success with STATE retires the proof on server and device" and "... without STATE ..." |
| 7.1.2 | A negative store result MUST NOT be erased by a later positive within the same run. Across runs, a validated `collected` proof replaces an earlier `partial` only for the same `collection_scope`. | An unsupported in-run claim erases a negative, or a proof is reused across scopes. | The typed `DONE.coverage` names each store once and the runtime no longer folds `coverage_diagnostics` records (PR #553), so no later record can replace a negative within a run; ATOM: "coverage: a later reported-collected proof replaces an earlier partial for the same scope"; PROJ: "v2 terminal proof for an old collection scope cannot cover the current scope" |
| 7.1.2 | A connection-wide verdict MUST NOT imply coverage for omitted or uninstrumented streams. | A connection-level reported-collected state hides an uninstrumented stream. | OP: "selected instrumented stream is accepted beside an uninstrumented stream"; PROJ: "selected-stream v2 proof cannot cover omitted manifest streams" |
| 7.1.3 | The runtime MUST commit an orderable terminal run record for every successful run, negotiated or not, with or without STATE, and the record MUST name its run and run sequence. | A run without a record leaves an earlier proof current. | RUNNER: "successful DONE without coverage retires earlier proof without STATE"; STALE: "journey: a later unnegotiated run with no STATE commits a terminal record that retires the proof"; ATOM: "run start: the route issues a connection-scoped sequence and an exact replay returns it" |
| 7.1.3 | A positive MUST be published only after a successful DONE, exit 0, durable admission of the run's relevant effects, and completion of its checkpoint commits. | A positive is published for data that is not yet durable. | RUNNER: "runCollectorConnector rejects a valid concrete ${effectType} before terminal coverage" (admission side; the checkpoint side is covered only by the OP checkpoint test above) |
| 7.1.3 | The component MUST assign each run a sequence when the run starts, and the runtime MUST obtain it before it admits any effect. | Effects are admitted with no sequence, so no order exists. | ATOM: "run order: a second collector on one connection is ordered by run start, not by commit"; ATOM: "run start: the route issues a connection-scoped sequence and an exact replay returns it" |
| 7.1.3 | Run-start registration alone MUST NOT retire current positive coverage. | Registering a run with no effect hides the earlier proof or changes its as-of. | ATOM: "run start alone leaves earlier coverage and its as-of standing" |
| 7.1.3 | A run without an assigned sequence MUST NOT produce positive coverage. An observed terminal record or ingested batch without a sequence still retires earlier positive coverage. | An unordered run becomes eligible, or its observed effects leave an earlier proof current. | ATOM: "run order: an unregistered attempt retires prior coverage and cannot establish a proof" |
| 7.1.3 | An observed event of the same or a later run MUST retire the positive to unknown. | An attempt does not retire the proof. | JOUR: "J2: a batch the server receives and rejects after a reported-collected run retires the proof on server and device"; JOUR: "J4: a failure report the server receives after a reported-collected run retires the proof"; JOUR: "J6: a runner killed after its records are admitted, before its terminal record, leaves the earlier report unknown"; ATOM: "crash after ingest: a later run's durable records retire an earlier positive without its terminal" |
| 7.1.3 | A terminal record of an earlier run that arrives later MUST NOT become current. | A late, older proof becomes current. | ATOM: "run order: an older run's proof that arrives after a newer run's terminal record stays history"; JOUR: "J5: an older run's proof delivered after a newer run's terminal record stays history" |
| 7.1.3 | If a sequence or revision cannot be read, is missing, or is ambiguous, the result MUST be unknown. | An ambiguous order picks a proof. | STALE: "revision: an unreadable or mismatched revision, run sequence or storage epoch fails closed"; ATOM: "upgrade: rows from before the collection revision fail closed, and the next proof is current" |
| 7.1.3 | The runtime MUST NOT compare wall-clock timestamps to decide currency. | A skewed clock reorders evidence. | STALE: "revision: a later state commit retires the proof when the server clock has gone back"; STALE: "revision: a newer proof committed with the clock set back is the current proof" |
| 7.1.3 | An exact replay MUST return the stored receipt and change neither the run sequence nor the coverage. | A replay takes a revision and retires a proof, or fails after an inventory change. | ATOM: "replay: an exact terminal replay after an inventory change gets its receipt; a conflicting duplicate fails atomically"; OP: "SQLite route operation composes authorization with 201, exact response-loss replay, and non-disclosing 409"; RESTART: "cursor-aware response-loss restart exact-replays once on ${backend}" |
| 7.1.3 | A different record for the same run MUST fail and write nothing. | A second record overwrites the receipt. | OP: "divergent receipt conflict returns a typed non-disclosing 409" |
| 7.1.3 | The component MUST assign a monotonic per-connection revision to every observed event that can establish or retire positive coverage. | Events are unordered, so the current proof is ambiguous. | STALE: "revision: a distinct state commit at the proof's own instant retires it"; STATE-PG: "real PostgreSQL: the collection revision orders commits and observed events, and the fence reads the run it names" (skipped unless `PDPP_TEST_POSTGRES_URL` is set) |
| 7.1.3 | The admitted effect observes the run's sequence and retires earlier positive coverage. | An admitted effect before the terminal record leaves the proof current. | ATOM: "crash after ingest: a later run's durable records retire an earlier positive without its terminal"; JOUR: "J6: a runner killed after its records are admitted, before its terminal record, leaves the earlier report unknown" |
| 7.1.3 | The component MUST NOT keep positive coverage to avoid retiring it. | A false positive is kept to avoid an unknown result. | JOUR: "J2: a batch the server receives and rejects after a reported-collected run retires the proof on server and device" |
| 7.1.3 | Server-owned scope state, heartbeats, gap recoveries, and grant-scoped state MUST NOT take a revision or retire positive coverage. | Liveness writes churn the proof to unknown. | STALE: "revision: a later server-owned scope write is not an event and does not retire the proof" (heartbeats specifically: no direct test) |
| 7.1.3 | A restore that can regress sequences or terminal records MUST reset positives to unknown until a run assigned after the restore commits a current record. | A restored older proof is current again. | ATOM: "restore: the restore step makes a restored proof unknown until a new eligible terminal" |
| 7.1.3 | The component MUST disclose the restore paths it does not detect. | An owner trusts coverage after an undetected restore. | none, by nature: a documentation duty; "Restore incarnation" and "Limits" above are the disclosure |
| 7.1.3 | A device runtime MUST NOT report a lane as covered while a failure barrier or unadmitted work of a later attempt remains open. | The device shows reported collected over unadmitted work. | LC: "a later run whose record batch stays ready makes an earlier reported-collected receipt unadmitted"; LC: "a pass that fails before its scan leaves an earlier reported-collected receipt unadmitted"; LC: "a run aborted before start leaves an earlier reported-collected receipt unadmitted" |
| 7.1.4 | Every projection that shows coverage MUST carry the run identifier and run sequence, the release digest, and the revision and commit time. | Coverage is shown without the run or release it describes. | STALE: "as-of: a shown proof carries its run id, release digest, revision and commit time" |
| 7.1.4 | A proof with no recorded release MUST show the digest as absent. | A digest is shown for a release that is unknown. | PROJ: "a v2 proof with no recorded release shows its digest as absent: ${label}" (unknown, no as-of on list or detail, reason `coverage_unknown_artifact_unpinned`) |
| 7.1.4 | Owner-facing text MUST present coverage as of its time, not as a present-tense claim. | A stale proof reads as current. | CONSOLE: "coverage chip reads 'complete as of <time>' when the reference names the run it describes"; CONSOLE: "per-stream coverage reads 'complete as of <time>' with the connection's as-of" |
| 7.1.4 | A runtime MUST retain the run's bindings and MUST revalidate them before it reuses a positive. | A positive is reused across accounts or boundaries. | PROJ: "persisted terminal coverage cannot cross a source binding generation"; OP: "a run bound to its registered release remains valid after the connector catalog advances" |
| 7.1.4 | Metadata-only inventory coverage MUST NOT be displayed as completeness of the underlying content. | Inventory reads as complete content. | OP: "proven empty content is a reported-collected claim whether or not the stream is metadata-only" |
| 7.1.4 | A DETAIL_COVERAGE or STREAM_EVIDENCE projection SHOULD carry the same facts. | (SHOULD, so not a conformance requirement.) | none, by nature: a SHOULD, and the profile leaves those projections runtime-specific |
| 7.1 | Runtime conformance: the rows above, as one checklist. | (Aggregate.) | the rows above |
Section 8 guidance (non-normative): `coverage.version` versions this payload only; it does not replace `protocol_version`. Implementations should not assume that older runtimes or closed manifest validators ignore unknown fields.

### Gaps

Rows marked "none, by nature" have no test, for the reason in the cell:

- 5.1: no code path reads the echoed string except the equality check, so
  there is no authorization path to test.
- 7.1.3: the disclosure of undetected restore paths is a documentation duty.
- 7.1.4: the DETAIL_COVERAGE and STREAM_EVIDENCE sentence is a SHOULD.

The two Section 8 statements are non-normative guidance and do not add
conformance requirements. The 7.1.3 restore disclosure remains normative,
because a reviewer can check it against this note.

Rows marked "none (gap)" or "none direct (gap)" are connector obligations
that data-connectors PR #539 owns: the 3.2 identifier rule, the 7.1.2
omission for a stream without inventory, the 7.1.2 absence and file-read
rule, and the 7.1.2 `scoped` rule. The DC tests check only the profile's
wording. This repository tests the runtime and server halves of the
inventory rule: the collector requests no evidence when a selected stream
has no inventory (`packages/local-collector/test/collection-profiles.test.ts`:
"RUN_COVERAGE_V1 without a requested stream inventory does not request
evidence"), and the server rejects a claim for such a
stream (OP: "the terminal endpoint rejects a claim for a stream with no
declared inventory"). No code in this repository derives a Section 3.3.9
binding or effective-authority record from `scoped`. It only qualifies
coverage.

### Spec gate decisions

- Cross-run negatives: a positive applies only to its bound `collection_scope`.
  A later fully validated `collected` proof replaces an earlier `partial` for
  that same scope. It does not establish coverage for another scope.
- Effective scope: the current fingerprint binds `since` and source roots, not
  per-stream `resources` or the requested stream set. When a runtime cannot
  bind the effective scope, it requests no evidence; this is conformant. The
  current runtime suppresses evidence when a START names resources.
- Negotiation: a manifest must declare `RUN_COVERAGE_V1`, use a base profile
  the runtime supports, and give every requested stream a non-empty
  `coverage_stores` inventory. The effective scope must bind to
  `collection_scope`. Otherwise the runtime omits
  `START.run_coverage_version`. The extension does not establish conformance
  to an unsupported base profile; this runtime refuses 0.3.0 until it
  implements that profile in full.
