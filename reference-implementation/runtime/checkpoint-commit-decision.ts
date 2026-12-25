// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Checkpoint commit decision — which staged STATE_STREAM cursors a run may
 * commit at DONE.
 *
 * THE INVARIANT
 * -------------
 * A cursor may move past a row only when that row is collected or has a
 * durable work item that replays it independently of the cursor. Once a cursor
 * commits, the next run starts after it; anything behind it that nothing
 * durable remembers is lost.
 *
 * A staged STATE_STREAM is withheld when any of these holds:
 *
 * 1. A manifest-declared detail stream of that parent sent no DETAIL_COVERAGE
 *    report for it (`coverage_report_missing`).
 * 2. A DETAIL_COVERAGE report leaves a required key unaccounted
 *    (`coverage_shortfall`). A required key is accounted (Section 5.6) by:
 *    - a hydrated declaration, unless the RS rejected a record for that key
 *      this run. A rejection uncredits the key whatever the connector says;
 *      a durable gap for the key still covers it. No accepted record behind a
 *      hydrated declaration is required (Section 5.6), whatever the manifest
 *      declares: a parent with no detail records (an empty parent) can list
 *      its key as hydrated, and withholding it would stall its cursor on
 *      every run; or
 *    - a pending or recovered durable DETAIL_GAP, or one that was set aside and
 *      waits for the next connector version, for the same stream, key and
 *      parent boundary. Declared `gap_keys` alone account for nothing.
 *    Runtime-specific `empty_keys`, `unchanged_keys` and `optional_skip_keys`
 *    are not accounting. They neither credit a key nor release a checkpoint.
 *    Rejection and gap evidence are read once at DONE, after the final flush.
 * 3. A data stream that maps to it reported an omission with no durable work
 *    item (`reported_omission`): a `stream_collection_failed` SKIP_RESULT, or a
 *    retryable SKIP_RESULT without a runtime continuation. An omission that
 *    names no stream withholds every staged cursor: nothing proves any cursor
 *    is clear of it.
 *
 * STREAM_EVIDENCE is diagnostic only (Section 5.7). It never gates a checkpoint,
 * including its `unaccounted` count, so it is not an input to this decision.
 *
 * Every other staged STATE_STREAM commits.
 *
 * Pure: no I/O, no clock. The runtime collects the inputs while the run
 * streams, calls this once at DONE, then records the gaps and commits.
 */

import { QUARANTINE_CLASS } from "./recovery-quarantine.ts";

/**
 * One DETAIL_COVERAGE report for one (state_stream, detail stream) boundary,
 * with the fields that can decide a commit. The runtime-specific arrays
 * (`empty_keys`, `unchanged_keys`, `optional_skip_keys`) are parsed and shown
 * elsewhere; they carry no commit authority here.
 */
export interface CoverageReport {
  /** Keys the connector declared hydrated (Section 5.6). */
  hydratedKeys: ReadonlySet<string>;
  /** Keys with a record of `stream` the RS rejected this run and never accepted. */
  rejectedKeys: ReadonlySet<string>;
  requiredKeys: readonly string[];
  stream: string;
}

/**
 * The required keys a hydrated declaration accounts for and no rejection
 * contradicts. A declared `covered` count never exceeds this: a durable gap
 * accounts for a key in the commit decision but is not hydration.
 */
export function coveredRequiredKeys(report: CoverageReport): string[] {
  return report.requiredKeys.filter(
    (key) =>
      report.hydratedKeys.has(key) &&
      !report.rejectedKeys.has(key)
  );
}

/** The fields of a durable detail-gap row that can credit a required key. */
export interface DurableGapEvidence {
  parent_stream?: string | null;
  reason?: string | null;
  record_key?: string | number | null;
  status?: string;
  stream?: string;
}

/** The SKIP_RESULT reasons that gate a checkpoint. STREAM_EVIDENCE is not one (Section 5.7). */
export type OmissionSource = "retryable_skip" | "stream_collection_failed";

/**
 * A report of rows a run did not collect. `stream` is the data stream that
 * omitted them, or null when the report named none: then no cursor is known
 * to be clear of the omitted rows, so it withholds every staged cursor.
 */
export interface ReportedOmission {
  source: OmissionSource;
  stream: string | null;
}

export interface CheckpointCommitInput {
  /** Manifest `parent_streams` per detail stream. */
  readonly detailParentsByStream: ReadonlyMap<string, ReadonlySet<string>>;
  readonly coverageByStateStream: ReadonlyMap<string, readonly CoverageReport[]>;
  readonly durableGaps: readonly DurableGapEvidence[];
  readonly inScopeStreams: ReadonlySet<string>;
  readonly omissions: readonly ReportedOmission[];
  /** Staged STATE_STREAM keys, in staging order. */
  readonly stagedStateStreams: readonly string[];
  /** Manifest `state_stream` per data stream. */
  readonly stateStreamByStream: ReadonlyMap<string, string>;
}

export type WithholdReason =
  | { kind: "coverage_report_missing"; stateStream: string; stream: string }
  | {
      kind: "coverage_shortfall";
      missingKeyCount: number;
      requiredKeyCount: number;
      stateStream: string;
      stream: string;
    }
  | {
      kind: "reported_omission";
      source: OmissionSource;
      stateStream: string;
      stream: string | null;
    };

export interface CheckpointCommitDecision {
  /** STATE_STREAM keys to commit, in staging order. */
  commit: string[];
  /** Every reason, grouped by staged STATE_STREAM in staging order. */
  withheld: WithholdReason[];
}

export function decideCheckpointCommits(input: CheckpointCommitInput): CheckpointCommitDecision {
  const commit: string[] = [];
  const withheld: WithholdReason[] = [];
  for (const stateStream of input.stagedStateStreams) {
    const reasons = [
      ...missingCoverageReports(input, stateStream),
      ...coverageShortfalls(input, stateStream),
      ...omissionsOwnedBy(input, stateStream),
    ];
    if (reasons.length) {
      withheld.push(...reasons);
    } else {
      commit.push(stateStream);
    }
  }
  return { commit, withheld };
}

/**
 * Every STATE_STREAM that owns a data stream's checkpoint. Manifest declaration
 * is authoritative: a `parent_streams` stream names every declared parent,
 * whether or not that parent got a live DETAIL_COVERAGE report (an omitting
 * stream's live evidence is incomplete, so trusting only what arrived would
 * under-withhold). Otherwise the static `state_stream`, else the stream itself.
 */
function stateStreamsOwning(
  dataStream: string,
  input: Pick<CheckpointCommitInput, "detailParentsByStream" | "stateStreamByStream">
): ReadonlySet<string> {
  const declaredParents = input.detailParentsByStream.get(dataStream);
  if (declaredParents?.size) {
    return new Set([...declaredParents].map((parent) => stateStreamOf(parent, input)));
  }
  return new Set([stateStreamOf(dataStream, input)]);
}

/**
 * The staged STATE_STREAM key a data stream checkpoints under: its static
 * `state_stream`, else itself. A declared parent can itself be a state_stream
 * child, so raw `parent_streams` names must pass through this too.
 */
function stateStreamOf(stream: string, input: Pick<CheckpointCommitInput, "stateStreamByStream">): string {
  return input.stateStreamByStream.get(stream) || stream;
}

/**
 * The data streams whose records a committed `stateStream` cursor vouches
 * for: the stream itself, then every stream it owns (see stateStreamsOwning),
 * in `dataStreams` order. STATE must make all of their buffered records
 * durable before it stages the cursor.
 */
export function streamsCheckpointedBy(
  stateStream: string,
  dataStreams: Iterable<string>,
  input: Pick<CheckpointCommitInput, "detailParentsByStream" | "stateStreamByStream">
): string[] {
  const owned = [...dataStreams].filter(
    (stream) => stream !== stateStream && stateStreamsOwning(stream, input).has(stateStream)
  );
  return [stateStream, ...owned];
}

function missingCoverageReports(input: CheckpointCommitInput, stateStream: string): WithholdReason[] {
  const reports = input.coverageByStateStream.get(stateStream) || [];
  const reasons: WithholdReason[] = [];
  for (const [stream, parents] of input.detailParentsByStream) {
    if (
      input.inScopeStreams.has(stream) &&
      [...parents].some((parent) => stateStreamOf(parent, input) === stateStream) &&
      !reports.some((report) => report.stream === stream)
    ) {
      reasons.push({ kind: "coverage_report_missing", stateStream, stream });
    }
  }
  return reasons;
}

function coverageShortfalls(input: CheckpointCommitInput, stateStream: string): WithholdReason[] {
  const reasons: WithholdReason[] = [];
  for (const report of input.coverageByStateStream.get(stateStream) || []) {
    const gapKeys = durableGapKeys(input, report.stream, stateStream);
    const covered = new Set(coveredRequiredKeys(report));
    const missingKeyCount = report.requiredKeys.filter((key) => !(gapKeys.has(key) || covered.has(key))).length;
    if (missingKeyCount) {
      reasons.push({
        kind: "coverage_shortfall",
        missingKeyCount,
        requiredKeyCount: report.requiredKeys.length,
        stateStream,
        stream: report.stream,
      });
    }
  }
  return reasons;
}

/**
 * Keys of pending, recovered or set-aside durable gaps for `stream` under `stateStream`. A set-aside gap is kept and
 * opened again for the next connector version, so holding the position for it would only read everything again.
 * A gap with no parent can stand for a single-parent stream only; for a
 * multi-parent stream it cannot say which boundary it belongs to.
 */
function durableGapKeys(input: CheckpointCommitInput, stream: string, stateStream: string): Set<string> {
  const hasMultipleParents = (input.detailParentsByStream.get(stream)?.size || 0) > 1;
  const keys = new Set<string>();
  for (const gap of input.durableGaps) {
    if (
      gap.stream === stream &&
      (gap.status === "pending" || gap.status === "recovered" || isSetAside(gap)) &&
      (gap.parent_stream ? gap.parent_stream === stateStream : !hasMultipleParents) &&
      gap.record_key !== null &&
      gap.record_key !== undefined
    ) {
      keys.add(String(gap.record_key));
    }
  }
  return keys;
}

function isSetAside(gap: DurableGapEvidence): boolean {
  return gap.status === "terminal" && gap.reason === QUARANTINE_CLASS;
}

function omissionsOwnedBy(input: CheckpointCommitInput, stateStream: string): WithholdReason[] {
  return input.omissions
    .filter(
      (omission) => omission.stream === null || stateStreamsOwning(omission.stream, input).has(stateStream)
    )
    .map((omission) => ({
      kind: "reported_omission",
      source: omission.source,
      stateStream,
      stream: omission.stream,
    }));
}

/**
 * Consecutive runs a state stream's cursor may be withheld for the same reason
 * before the runtime reports a stall to the owner rather than a transient gap.
 */
export const CHECKPOINT_STALL_RUNS = 3;

/** One reason as a short, stable phrase; counts are left out so it is equal run to run. */
export function describeWithholdReason(reason: WithholdReason): string {
  const stream = reason.stream ?? "an unnamed stream";
  switch (reason.kind) {
    case "coverage_report_missing":
      return `no DETAIL_COVERAGE report from ${stream}`;
    case "coverage_shortfall":
      return `${stream} left required keys uncredited`;
    default:
      return `${stream} reported an omission (${reason.source})`;
  }
}

/** A stable identity for one state stream's set of reasons: same reasons, same key. */
export function withholdReasonKey(reasons: readonly WithholdReason[]): string {
  return [...new Set(reasons.map(describeWithholdReason))].sort().join("; ");
}
