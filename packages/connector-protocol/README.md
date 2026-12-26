# @pdpp/connector-protocol

The connector authoring contract for [PDPP](https://github.com/PDP-Connect/pdpp) (the Personal Data Portability Protocol): the JSONL wire-protocol message types, the `LocalCollectorDefinition` type contract, the bootstrap/emit/scope-filter primitives connector authors import directly, and small text/auth/retry utilities connectors depend on.

Bottom of the dependency graph — this package depends on nothing in `@pdpp/collector-runtime` or `@pdpp/polyfill-connectors`, so connector authors never pull in the runtime package or its release schedule just to get the files they author against.

## Entry points

- `.` — the top-level connector-authoring types and primitives
- `./auth` — authentication helpers connectors use against upstream providers
- `./collector-definition` — the `LocalCollectorDefinition` contract
- `./connector-runtime-protocol` — the JSONL wire-protocol message types shared with `@pdpp/collector-runtime`
- `./http-retry` — retry-after/backoff helpers for HTTP-based connectors
- `./pdpp-safe-text` — text-safety helpers for connector-authored content
- `./safe-text-preview` — bounded text previews for connector-authored content

## Status

Published from [PDP-Connect/data-connect](https://github.com/PDP-Connect/data-connect), under `packages/connector-protocol`.

## Protocol rollout

Protocol version `0.0.3` adds the `BLOB` event and the `BLOB` protocol
capability. A connector declaring that capability writes and closes a regular JSON file in the
host-provided spool, then emits a `BLOB` descriptor immediately before the
matching `RECORD`. The host validates the descriptor, bytes, and record
binding before accepting that record. `validateHostBlobMessage` checks the
wire descriptor at the untyped boundary. `recordKeysEqual` defines binding:
scalar and compound keys are distinct, and compound member order matters.
A runtime must advertise `BLOB` only after it can durably ingest the bytes.
The signed profile's `host_blob_write` declaration separately limits streams,
spool size, and host permission; protocol capability negotiation does not grant it.
The reference runtime (`reference-implementation/runtime`) advertises it and
stores each blob through the server blob store. The local collector does not
advertise it and rejects any BLOB it sees. Merging this PR would trigger a
semantic-release minor publication; the consumer runtime must be ready before
merge.

Protocol version `0.0.2` (the `CONNECTOR_PROTOCOL_VERSION` constant exported
from `connector-runtime-protocol.ts`, tracked independently of this package's
own release version) adds the `STREAM_EVIDENCE` wire message. It is a breaking
wire addition for fail-closed runtimes that do not recognize that message, so
the runtime must be upgraded before a connector that emits it is distributed.

`STREAM_EVIDENCE` carries `considered` (the full count of keys a
`state_stream`-declared stream's own hydration lane considered this run) and
`outcomes: { emitted, unchanged, gapped, unaccounted }` — a disjoint
partition of those `considered` keys, not a scalar `covered` count. There is
no `covered` field on the wire: a single count can never distinguish
"emitted", "unchanged", "gapped", and "unaccounted" keys, so a reader that
wants a `covered` projection derives it as `outcomes.emitted +
outcomes.unchanged`, deliberately excluding `gapped` and `unaccounted`.
`outcomes.emitted + outcomes.unchanged + outcomes.gapped +
outcomes.unaccounted` MUST equal `considered` exactly; every count field is
capped at `Number.MAX_SAFE_INTEGER`. Call `validateStreamEvidenceCounts` at
the untyped wire boundary (immediately after `JSON.parse`) to enforce the
bounds and the sum check — the type system alone cannot, since the value
arrives as `unknown` JSON.

| Connector                                | Runtime                                   | Result                                  |
| ---------------------------------------- | ----------------------------------------- | --------------------------------------- |
| old connector                            | new runtime                               | compatible; no new message is emitted   |
| new connector emitting `STREAM_EVIDENCE` | old fail-closed runtime                   | incompatible; pre-spawn gate rejects it |
| new connector                            | new runtime advertising `STREAM_EVIDENCE` | compatible                              |

Connectors declare protocol capabilities with `protocol_capabilities`. The
runtime advertises `protocolVersion` and `protocolCapabilities`, and rejects
unknown names and missing required capabilities before spawning a connector
(`unsupportedRequiredProtocolCapabilities`). `DETAIL_COVERAGE_KEY_SETS`,
`RUN_COVERAGE_V1` and `CONDITIONAL_RECORDS` are elective: a runtime that does not
advertise them still starts the connector. A host that lists `CONDITIONAL_RECORDS`
in START applies three optional fields of a RECORD. `only_if_absent: true` marks an
incomplete copy: it is stored only where no record has that key. With `missing_fields`,
the names of every field the copy lacks, it also replaces a stored record that lacks all
of them (absent or null, top level only). Only a host where one store decides for all
writers may list the capability. `replaced_by` on a
delete lists the keys that take the record's place: the delete applies only when all
of them are stored. Other hosts drop these fields, so a connector sends them only to a
host that lists the capability. Store evidence is a separately versioned extension
(`coverage.version: 1`) that applies to base profiles `0.1.0`, `0.2.0`, and
`0.3.0`; declaring `RUN_COVERAGE_V1` does not make a runtime conformant to a
base profile it does not implement. This runtime accepts base profiles `0.1.0`
and `0.2.0`, and refuses `0.3.0` until it implements the full profile. A
manifest that declares `DETAIL_COVERAGE_KEY_SETS` or `OBSERVATION` must use
base profile `0.2.0` on this runtime, while a stream that declares `coverage_stores` must also
declare `RUN_COVERAGE_V1` (`collectionProfileDeclarationError`). The collector
requests `START.run_coverage_version` only when the manifest declares the
extension, uses a supported base profile, inventories every requested stream,
and the effective scope is bound in `collection_scope`.
`SKIP_RESULT.boundary_claim` is optional, does not require a protocol
capability, and is disclosure-only: it never affects, reduces, or
excludes anything from the servable denominator, coverage calculation, or
connection/system health rollup, even when an independently recorded
coverage horizon agrees with it.

The committed `artifact.json` binds the package version and source-input digest
to a reproducible npm tarball digest. Run `npm run artifact:verify` after any
protocol or package build change. Run `npm run artifact:generate` when the
expected artifact metadata must be regenerated.
