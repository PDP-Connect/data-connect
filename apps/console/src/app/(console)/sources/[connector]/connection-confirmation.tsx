// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Input } from "@pdpp/operator-ui/ui/input";
import { Select } from "@/components/ui/select.tsx";
import { Textarea } from "@/components/ui/textarea.tsx";
import { personDate, type PersonZone } from "../../history/day-cut.ts";
import { PendingButton } from "../../components/pending-button.tsx";
import { formatRelative } from "@pdpp/display";
import React from "react";
import {
  type boundaryClaimGaps,
  COVERAGE_HORIZON_BASES,
  COVERAGE_HORIZON_REASONS,
  coverageHorizonCandidateDisclosure,
  LOSS_CAUSES,
  LOSS_SCOPES,
  lossAcknowledgementCandidateDisclosure,
  pendingHorizonConfirmations,
  pendingLossAcknowledgements,
} from "../../lib/generic-confirmation-evidence.ts";
import type { RefAcknowledgedLossRecord, RefCoverageHorizon } from "../../lib/ref-client.ts";
import { ACTION_ERROR_COPY } from "./source-detail-copy.ts";


type ConfirmationAction = (formData: FormData) => void | Promise<void>;

interface Props {
  acknowledgeConnectionLossAction: ConfirmationAction;
  acknowledgedLoss: RefAcknowledgedLossRecord | null | undefined;
  confirmCoverageHorizonAction: ConfirmationAction;
  connectionId: string | null;
  error?: string;
  latestKnownGaps: readonly unknown[] | null | undefined;
  message?: string;
  pendingHorizons: readonly RefCoverageHorizon[] | null | undefined;
  /** The person's own zone; a date here is the day it was for them. */
  zone: PersonZone;
  /** The person's language, for every date written here. */
  language: string;
}

function formatValue(value: string | null | undefined, zone: PersonZone, language: string): string {
  if (!value?.trim()) return "Not supplied";
  if (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) return formatChoice(value);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Date unavailable";
  const now = Date.now();
  if (Math.abs(now - date.getTime()) < 7 * 24 * 60 * 60 * 1000) return formatRelative(date, now);
  return personDate(value, zone, language, now);
}

function formatInputDate(value: string | null | undefined): string {
  return value && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : "";
}

function formatChoice(value: string): string {
  return value.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
}

function EvidenceField({ label, value, zone, language }: { label: string; value: string | null | undefined; zone: PersonZone; language: string }) {
  return (
    <div>
      <dt className="pdpp-caption text-muted-foreground">{label}</dt>
      <dd className="pdpp-body break-words text-foreground">{formatValue(value, zone, language)}</dd>
    </div>
  );
}

function HorizonEvidence({ horizons, language, zone }: { horizons: readonly RefCoverageHorizon[]; language: string; zone: PersonZone }) {
  if (horizons.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-3">
      <h3 className="pdpp-body font-medium text-foreground">Recorded history boundaries</h3>
      {horizons.map((horizon) => (
    <div className="border-t border-border pt-3" key={horizon.horizonId}>
          <dl className="grid gap-3 sm:grid-cols-2">
            <EvidenceField language={language} zone={zone} label="Kind of record" value={horizon.stream} />
            <EvidenceField language={language} zone={zone} label="Earliest available" value={horizon.earliestAvailable} />
            <EvidenceField language={language} zone={zone} label="Basis" value={horizon.basis} />
            <EvidenceField language={language} zone={zone} label="Reason" value={horizon.reason} />
            <EvidenceField language={language} zone={zone} label="Confirmed by" value={horizon.confirmedBy} />
            <EvidenceField language={language} zone={zone} label="Confirmed at" value={horizon.confirmedAt} />
            <EvidenceField language={language} zone={zone} label="Superseded at" value={horizon.supersededAt} />
            <EvidenceField language={language} zone={zone} label="Superseded by" value={horizon.supersededByHorizonId} />
            <EvidenceField language={language} zone={zone} label="Status" value={horizon.supersededAt === null ? "Current" : "Superseded"} />
            <EvidenceField language={language} zone={zone} label="Note" value={horizon.note} />
          </dl>
        </div>
      ))}
    </div>
  );
}

function HorizonForm({
  action,
  connectionId,
  stream,
  candidate,
}: {
  action: ConfirmationAction;
  connectionId: string;
  stream: string;
  candidate: ReturnType<typeof boundaryClaimGaps>[number];
}) {
  return (
    <form action={action} className="flex flex-col gap-3 border-t border-border pt-4">
      <input name="connection_id" type="hidden" value={connectionId} />
      <input name="stream" type="hidden" value={stream} />
      <div>
        <h3 className="pdpp-body font-medium text-foreground">Confirm {stream} history boundary</h3>
        <p className="pdpp-caption mt-1 text-muted-foreground">{coverageHorizonCandidateDisclosure(candidate).replace("the connection's health", "the data source's health")}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="pdpp-caption flex flex-col gap-1 text-muted-foreground">
          Basis
          <Select
            className="rounded-md border border-border bg-background px-2 py-1.5 text-foreground"
            defaultValue={candidate.basis ?? ""}
            name="basis"
            required
          >
            <option disabled value="">
              Select a basis
            </option>
            {COVERAGE_HORIZON_BASES.map((basis) => (
              <option key={basis} value={basis}>
                {formatChoice(basis)}
              </option>
            ))}
          </Select>
        </label>
        <label className="pdpp-caption flex flex-col gap-1 text-muted-foreground">
          Reason
          <Select
            className="rounded-md border border-border bg-background px-2 py-1.5 text-foreground"
            defaultValue={candidate.reason ?? ""}
            name="reason"
            required
          >
            <option disabled value="">
              Select a reason
            </option>
            {COVERAGE_HORIZON_REASONS.map((reason) => (
              <option key={reason} value={reason}>
                {formatChoice(reason)}
              </option>
            ))}
          </Select>
        </label>
      </div>
      <label className="pdpp-caption flex flex-col gap-1 text-muted-foreground">
        Earliest available (optional)
        <Input
          className="rounded-md border border-border bg-background px-2 py-1.5 text-foreground"
          defaultValue={formatInputDate(candidate.earliestAvailable)}
          name="earliest_available"
          type="date"
        />
      </label>
      <label className="pdpp-caption flex flex-col gap-1 text-muted-foreground">
        Note (optional)
        <Textarea
          className="min-h-16 rounded-md border border-border bg-background px-2 py-1.5 text-foreground"
          defaultValue={candidate.note ?? ""}
          name="note"
        />
      </label>
      <div>
        <PendingButton tone="outlined" type="submit" pendingLabel="Working…">
          Record history boundary
        </PendingButton>
      </div>
    </form>
  );
}

function LossEvidence({ record, language, zone }: { record: RefAcknowledgedLossRecord; language: string; zone: PersonZone }) {
  return (
    <div className="border-t border-border pt-3">
      <h3 className="pdpp-body font-medium text-foreground">Recorded loss acknowledgement</h3>
      <dl className="mt-3 grid gap-3 sm:grid-cols-2">
        <EvidenceField language={language} zone={zone} label="Cause" value={record.cause} />
        <EvidenceField language={language} zone={zone} label="Scope" value={record.scope} />
        <EvidenceField language={language} zone={zone} label="Acknowledged by" value={record.acknowledgedBy} />
        <EvidenceField language={language} zone={zone} label="Acknowledged at" value={record.acknowledgedAt} />
        <EvidenceField language={language} zone={zone} label="Kinds of record" value={record.streams?.join(", ") || "All kinds of record"} />
        <EvidenceField language={language} zone={zone} label="Note" value={record.note} />
      </dl>
    </div>
  );
}

function LossForm({
  action,
  connectionId,
  stream,
  candidate,
}: {
  action: ConfirmationAction;
  connectionId: string;
  stream: string;
  candidate: ReturnType<typeof pendingLossAcknowledgements>[number];
}) {
  return (
    <form action={action} className="flex flex-col gap-3 border-t border-border pt-4">
      <input name="connection_id" type="hidden" value={connectionId} />
      <input name="stream" type="hidden" value={stream} />
      <div>
        <h3 className="pdpp-body font-medium text-foreground">Acknowledge missing {stream} data</h3>
        <p className="pdpp-caption mt-1 text-muted-foreground">{lossAcknowledgementCandidateDisclosure(candidate).replace("the connection's health", "the data source's health")}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="pdpp-caption flex flex-col gap-1 text-muted-foreground">
          Cause
          <Select
            className="rounded-md border border-border bg-background px-2 py-1.5 text-foreground"
            defaultValue={candidate.cause ?? ""}
            name="cause"
            required
          >
            <option disabled value="">
              Select a cause
            </option>
            {LOSS_CAUSES.map((cause) => (
              <option key={cause} value={cause}>
                {formatChoice(cause)}
              </option>
            ))}
          </Select>
        </label>
        <label className="pdpp-caption flex flex-col gap-1 text-muted-foreground">
          Scope
          <Select
            className="rounded-md border border-border bg-background px-2 py-1.5 text-foreground"
            defaultValue={candidate.scope ?? ""}
            name="scope"
            required
          >
            <option disabled value="">
              Select a scope
            </option>
            {LOSS_SCOPES.map((scope) => (
              <option key={scope} value={scope}>
                {formatChoice(scope)}
              </option>
            ))}
          </Select>
        </label>
      </div>
      <label className="pdpp-caption flex flex-col gap-1 text-muted-foreground">
        Your name
        <Input
          className="rounded-md border border-border bg-background px-2 py-1.5 text-foreground"
          name="acknowledged_by"
          required
          type="text"
        />
      </label>
      <label className="pdpp-caption flex flex-col gap-1 text-muted-foreground">
        Note (optional)
        <Textarea
          className="min-h-16 rounded-md border border-border bg-background px-2 py-1.5 text-foreground"
          defaultValue={candidate.note ?? ""}
          name="note"
        />
      </label>
      <div>
        <PendingButton tone="outlined" type="submit" pendingLabel="Working…">
          Record loss acknowledgement
        </PendingButton>
      </div>
    </form>
  );
}

export function ConnectionConfirmation({
  acknowledgedLoss,
  acknowledgeConnectionLossAction,
  connectionId,
  confirmCoverageHorizonAction,
  error,
  latestKnownGaps,
  message,
  language,
  pendingHorizons,
  zone,
}: Props) {
  if (!connectionId) {
    return null;
  }
  const pendingBoundaryGaps = pendingHorizonConfirmations(latestKnownGaps, pendingHorizons);
  const pendingLossGaps = pendingLossAcknowledgements(latestKnownGaps, acknowledgedLoss);
  const hasCurrentHorizon = (pendingHorizons ?? []).some((horizon) => horizon.supersededAt === null);
  if (
    !hasCurrentHorizon &&
    pendingBoundaryGaps.length === 0 &&
    pendingLossGaps.length === 0 &&
    !acknowledgedLoss &&
    !error &&
    !message
  ) {
    return null;
  }

  return React.createElement(
    "section",
    { className: "flex flex-col gap-4", id: "history-confirmation" },
    <div>
      <h2 className="pdpp-heading text-foreground">History and loss confirmation</h2>
      <p className="pdpp-caption mt-1 text-muted-foreground">
        Review the saved evidence and record your acknowledgement. These records do not change retained data or
        data source health.
      </p>
    </div>,
    error ? (
      <div className="pdpp-caption mb-4 text-destructive" role="alert">
        <p>{ACTION_ERROR_COPY}</p>
        <details className="mt-1 text-muted-foreground">
          <summary className="cursor-pointer">Technical details</summary>
          <code className="mt-1 block break-words font-mono text-xs">{error}</code>
        </details>
      </div>
    ) : null,
    message ? <p className="pdpp-caption mb-4" role="status">{message}</p> : null,
    pendingBoundaryGaps.map((candidate) => (
      <HorizonForm
        action={confirmCoverageHorizonAction}
        candidate={candidate}
        connectionId={connectionId}
        key={candidate.stream}
        stream={candidate.stream}
      />
    )),
    pendingLossGaps.map((candidate) => (
      <LossForm
        action={acknowledgeConnectionLossAction}
        candidate={candidate}
        connectionId={connectionId}
        key={`loss-${candidate.stream}`}
        stream={candidate.stream}
      />
    )),
    <HorizonEvidence horizons={pendingHorizons ?? []} language={language} zone={zone} />,
    acknowledgedLoss ? <LossEvidence record={acknowledgedLoss} language={language} zone={zone} /> : null
  );
}
