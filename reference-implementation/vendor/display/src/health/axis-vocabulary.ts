// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The owner-facing vocabulary for the reference's connection-health axes.
 *
 * This module is the SINGLE source of the words an owner reads for a
 * coverage / freshness / outbox / attention axis. It lives in
 * `@pdpp/display` — not in the console app — because more than one surface
 * must say the same thing about the same evidence:
 *
 *   - the console `/sources` page and its source-detail subpages, and
 *   - `pdpp ref sources`, the headless CLI that exists so an agent and the
 *     owner can read the SAME rendered verdict rather than the agent reading
 *     raw `connector_summary_evidence` rows (the INPUTS) while the owner reads
 *     the rendered UI (the OUTPUT). Those two diverged badly enough to cause
 *     repeated miscommunication; a second copy of these strings would
 *     reintroduce exactly that drift.
 *
 * Nothing here reads the network, touches React, or depends on a framework.
 * The axis KEYS are the reference server's durable wire contract; the
 * `value`/`title` text is owner-facing copy this module owns. Where the two
 * deliberately diverge (`deferred`, `terminal_gap`) the reason is commented
 * inline — do not "fix" the mismatch by renaming a wire key.
 */

export type EvidenceTone = "neutral" | "success" | "warning" | "danger";

export interface AxisChip {
  /** The axis name (e.g. "Coverage", "Freshness"). Rendered muted. */
  dimension: string;
  /** Short owner-facing label (e.g. "Coverage · gaps"). Kept for backward compat/tooltips. */
  label: string;
  /** Long-form hover/tooltip — describes what the chip means. */
  title: string;
  tone: EvidenceTone;
  /** The axis state value (e.g. "gaps", "fresh"). Rendered prominent. */
  value: string;
}

/** The reference's `connection_health.axes.coverage` domain. */
export type CoverageAxis =
  | "complete"
  | "deferred"
  | "gaps"
  | "inventory_only"
  | "partial"
  | "retryable_gap"
  | "terminal_gap"
  | "unavailable"
  | "unknown"
  | "unsupported";

/** The reference's `connection_health.axes.freshness` domain. */
export type FreshnessAxis = "fresh" | "stale" | "unknown";

/** The reference's `connection_health.axes.outbox` domain. */
export type OutboxAxis = "active" | "idle" | "stalled" | "unknown";

/** The reference's `connection_health.axes.attention` domain. */
export type AttentionAxis = "acknowledged" | "in_progress" | "none" | "open";

const COVERAGE_LABELS: Record<CoverageAxis, AxisChip> = {
  complete: {
    dimension: "Coverage",
    label: "Coverage · complete",
    title: "All required streams have durable evidence of complete coverage.",
    tone: "success",
    value: "complete",
  },
  deferred: {
    dimension: "Coverage",
    label: "Coverage · optional, not collected",
    title:
      "The connector says this data is not part of what it copies. This is expected and does not affect health.",
    tone: "neutral",
    // The underlying axis key stays "deferred" (durable manifest/runtime
    // contract — see AcceptedCoveragePolicy in connector-coverage-policy.ts).
    // "Deferred" read as queued/pending work to owners, contradicting the
    // settled, non-degrading semantics this axis actually carries. The
    // visible value/label now say plainly that this stream is optional and
    // not collected; the manifest-declaration detail moves to the title.
    value: "optional, not collected",
  },
  gaps: {
    dimension: "Coverage",
    label: "Coverage · gaps",
    title: "Required coverage has known retryable or terminal gaps.",
    tone: "warning",
    value: "gaps",
  },
  inventory_only: {
    dimension: "Coverage",
    label: "Coverage · complete (list only, by design)",
    title:
      "This type of data only copies a list, by design. The whole list was copied. Nothing is missing.",
    tone: "neutral",
    // B4 (owner ledger 2026-08-22): the owner asked whether the green/neutral
    // tone here was intentional. It is, and it is honest: `inventory_only` is an
    // AcceptedAbsencePolicy (packages/reference-contract/src/evidence/
    // coherence.ts) that the manifest declares, `hasOutstandingGap` excludes,
    // and `deriveForwardDisposition` resolves to `complete` — the connection
    // genuinely owes no further data. Tone therefore stays `neutral`. What was
    // wrong was the WORD: "inventory only" reads as a limitation the owner
    // might need to act on, so the value now states plainly that this is
    // complete by design.
    value: "complete (list only, by design)",
  },
  partial: {
    dimension: "Coverage",
    label: "Coverage · partial",
    title: "Some required streams collected only partial data.",
    tone: "warning",
    value: "partial",
  },
  retryable_gap: {
    dimension: "Coverage",
    label: "Coverage · retryable gap",
    title:
      "Some details are missing. DataConnect expects to copy them in a later sync. Records already copied stay valid. You do not need to do anything yet.",
    tone: "warning",
    value: "retryable gap",
  },
  terminal_gap: {
    dimension: "Coverage",
    label: "Coverage · won't backfill",
    title:
      "Some details will not be copied on their own. The connector or source needs a change first. Records already copied stay valid. This is not data loss. Open the latest sync to see which types of data are affected and what to do.",
    tone: "danger",
    // "terminal gap" is jargon. The value stays short for the chip; the title
    // carries the three things the owner actually needs (per design-notes/
    // dashboard-health-semantics-and-reliability-2026-06-01.md): what state this
    // is, whether current records are safe, and what can recover coverage. The
    // reference's coverage condition carries a `Review source coverage gaps`
    // remediation but not the specific cause/stream/time — that contract gap is
    // noted in the workstream report; the per-stream detail lives in the latest
    // run's known_gaps, which the connection detail page links to.
    value: "won't backfill",
  },
  unavailable: {
    dimension: "Coverage",
    label: "Coverage · unavailable",
    title:
      "The source does not offer this data. This is expected. It will not be tried again.",
    tone: "neutral",
    value: "unavailable",
  },
  unknown: {
    dimension: "Coverage",
    label: "Coverage · not measured",
    title:
      "Nothing has measured how much of this stream was collected, so we can't say whether it is complete. This is missing measurement, not proven missing data — records already collected stay valid.",
    tone: "neutral",
    // B2 (owner ledger 2026-08-22): the chip said "unknown" while the adjacent
    // forward-disposition line said "not measured" for the SAME underlying
    // state, so the owner read two vocabularies for one thing. The axis key
    // stays `unknown` (durable wire contract); the owner-facing word is now
    // "not measured" everywhere, matching FORWARD_DISPOSITION_LABELS.unmeasured
    // and SOURCE_WORK_GROUP_COPY.notMeasured. Tone stays `neutral` because
    // `reference-surface-topology` requires that unknown alone SHALL NOT
    // produce degraded tone — this is an absence of measurement, not a defect.
    value: "not measured",
  },
  unsupported: {
    dimension: "Coverage",
    label: "Coverage · unsupported",
    title:
      "The connector cannot copy this data. This is expected. It will not be tried again.",
    tone: "neutral",
    value: "unsupported",
  },
};

const FRESHNESS_LABELS: Record<FreshnessAxis, AxisChip> = {
  fresh: {
    dimension: "Freshness",
    label: "Freshness · fresh",
    title: "The last successful run is within policy.",
    tone: "success",
    value: "fresh",
  },
  stale: {
    dimension: "Freshness",
    label: "Freshness · stale",
    title: "The last successful run is outside the configured freshness window.",
    tone: "warning",
    value: "stale",
  },
  unknown: {
    dimension: "Freshness",
    label: "Freshness · not measured",
    title: "Nothing has measured how recent this data is, so we can't say whether it is up to date.",
    tone: "neutral",
    // B2: same one-word rule as the coverage axis — "not measured" is the
    // single owner-facing word for "no evidence has been taken", on every axis.
    value: "not measured",
  },
};

const OUTBOX_LABELS: Record<OutboxAxis, AxisChip> = {
  active: {
    dimension: "Saved uploads",
    label: "Saved uploads · sending",
    title: "Saved uploads are being sent.",
    // `active` means the local-device outbox is draining — a healthy,
    // progressing state. It previously shared `neutral` (muted grey) with
    // `unknown`, so an operator could not tell a draining outbox from one
    // whose evidence we could not read. `success` gives it a distinct,
    // non-alarming colour (the same green as `idle`); the value text
    // ("active" vs "idle") carries the finer distinction, and the row-level
    // pill still escalates an actively-draining outbox to a "Syncing" badge.
    tone: "success",
    value: "active",
  },
  idle: {
    dimension: "Saved uploads",
    label: "Saved uploads · none waiting",
    title: "No saved uploads are waiting.",
    tone: "success",
    value: "idle",
  },
  stalled: {
    dimension: "Saved uploads",
    label: "Saved uploads · stuck",
    title: "Saved uploads are stuck and not moving.",
    tone: "danger",
    value: "stalled",
  },
  unknown: {
    dimension: "Saved uploads",
    label: "Saved uploads · not measured",
    title: "Nothing has measured the upload queue on this device, so we can't say whether it is keeping up.",
    tone: "neutral",
    // B2: one word for "no evidence taken" across every axis.
    value: "not measured",
  },
};

const ATTENTION_LABELS: Record<AttentionAxis, AxisChip | null> = {
  acknowledged: {
    dimension: "Attention",
    label: "Attention · acknowledged",
    title: "Waiting on you; seen, not done yet.",
    tone: "warning",
    value: "acknowledged",
  },
  in_progress: {
    dimension: "Attention",
    label: "Attention · in progress",
    title: "You are working on it.",
    tone: "warning",
    value: "in progress",
  },
  none: null,
  open: {
    dimension: "Attention",
    label: "Attention · open",
    title: "Waiting on you.",
    tone: "warning",
    value: "open",
  },
};

export function formatCoverageAxis(axis: CoverageAxis | null | string | undefined): AxisChip {
  return formatKnownAxis(COVERAGE_LABELS, axis, "unknown", "Coverage");
}

export function formatFreshnessAxis(axis: FreshnessAxis | null | string | undefined): AxisChip {
  return formatKnownAxis(FRESHNESS_LABELS, axis, "unknown", "Freshness");
}

export function formatOutboxAxis(axis: OutboxAxis | null | string | undefined): AxisChip {
  return formatKnownAxis(OUTBOX_LABELS, axis, "unknown", "Outbox");
}

export function formatAttentionAxis(axis: AttentionAxis | null | string | undefined): AxisChip | null {
  if (axis === null) {
    return null;
  }
  if (axis !== undefined && Object.hasOwn(ATTENTION_LABELS, axis)) {
    return ATTENTION_LABELS[axis as AttentionAxis];
  }
  return {
    dimension: "Attention",
    label: "Attention · not measured",
    title: `This console does not recognize the attention state "${axis}" reported by the reference server, so it cannot say whether anything needs you.`,
    tone: "neutral",
    value: "not measured",
  };
}

function formatKnownAxis<T extends string>(
  labels: Record<T, AxisChip>,
  axis: T | null | string | undefined,
  fallback: T,
  labelPrefix: string
): AxisChip {
  if (axis !== null && axis !== undefined && Object.hasOwn(labels, axis)) {
    return labels[axis as T];
  }
  const fallbackChip = labels[fallback];
  if (axis === null) {
    return fallbackChip;
  }
  return {
    ...fallbackChip,
    dimension: labelPrefix,
    title: `This console does not recognize the ${labelPrefix.toLowerCase()} state "${axis}" reported by the reference server, so it cannot say what was measured.`,
    // B2: an unrecognized axis is still "we have no usable measurement", so it
    // uses the same one word rather than introducing a third vocabulary.
    value: "not measured",
  };
}
