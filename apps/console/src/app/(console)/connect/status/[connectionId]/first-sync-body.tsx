// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import Link from "next/link";
import { buttonClass } from "../../../components/button.tsx";
import { PendingButton } from "../../../components/pending-button.tsx";
import { Row, RowGroup } from "../../../components/row.tsx";
import { RunProgressLine } from "../../../components/run-progress.tsx";
import { TechnicalDetailsLink } from "../../../components/technical-details-link.tsx";
import { NO_NAME_FALLBACK } from "../../../lib/connection-display-name.ts";
import { recordCountLabel } from "../../../lib/record-count-label.ts";
import { firstSyncWords as words } from "../../../lib/source-status-words.ts";
import { durationWords } from "../../../syncs/[runId]/one-sync-model.ts";
import { ConnectTask, ConnectWorkingMark } from "../../../sources/add/connect-parts.tsx";
import { QuestionRow } from "../../question-row.tsx";
import { resultHref, sourceDetailHref } from "./connect-status-links.ts";
import { headingWords, type FirstSyncOutcome, type OutcomeLink } from "./first-sync-outcome.ts";
import { StopCopying } from "./stop-copying.tsx";

function LinkButton({ link, primary }: { link: OutcomeLink; primary: boolean }) {
  const className = buttonClass({ tone: primary ? "filled" : link.quiet ? "link" : "outlined" });
  if (link.href.startsWith("/connect/status/")) {
    // Check again must perform a fresh read, including when the URL is the same.
    return <a className={className} href={link.href}>{link.label}</a>;
  }
  return <Link className={className} href={link.href}>{link.label}</Link>;
}

type FormAction = (formData: FormData) => void | Promise<void>;

function PrimaryButton({
  primary,
  connectionId,
  resumeAction,
  retryAction,
}: {
  primary: NonNullable<FirstSyncOutcome["primary"]>;
  connectionId: string;
  resumeAction: FormAction;
  retryAction?: FormAction;
}) {
  if ("href" in primary) {
    return <LinkButton link={primary} primary />;
  }
  return (
    <form action={primary.action === "resume" ? resumeAction : retryAction}>
      <input name="connection_id" type="hidden" value={connectionId} />
      <PendingButton pendingLabel="Working…" tone="filled" type="submit">{primary.label}</PendingButton>
    </form>
  );
}

/** One task frame keeps the verdict, evidence and actions in the same order. */
export function FirstSyncBody({
  connectionId,
  connectorId,
  icon,
  name,
  outcome,
  resumeAction,
  retryAction,
  retryFailed = false,
  afterNote,
  below,
  preview = false,
}: {
  preview?: boolean;
  connectionId: string;
  connectorId?: string;
  icon?: ConnectorIconLike | null;
  name: string;
  outcome: FirstSyncOutcome;
  resumeAction: FormAction;
  retryAction?: FormAction;
  retryFailed?: boolean;
  /** A question about what the note just said. */
  afterNote?: React.ReactNode;
  /** What the person can do with the source itself, under everything about its sync. */
  below?: React.ReactNode;
}) {
  const { askNow, collected, missing, notCopied, progress } = outcome;
  // The page re-renders on its own refresh, so this stays current without a timer.
  const elapsed = progress?.startedAt ? durationWords(progress.startedAt, new Date().toISOString()) : null;
  const crumb = connectorId
    ? {
        href: sourceDetailHref({ connection_id: connectionId, connector_id: connectorId }),
        label: name.trim() && name !== NO_NAME_FALLBACK ? name : "Data source",
      }
    : { href: resultHref(connectionId), label: "Sync result" };
  return (
    <div data-testid={`first-sync-${outcome.kind}`}>
      <ConnectTask
        connectorKey={connectorId ?? ""}
        icon={icon}
        lastCrumb={crumb}
        name={name}
        title={headingWords(outcome.title)}
        step={outcome.step}
      >
        <div className="rr-g-stack">
          {progress ? <ConnectWorkingMark label={progress.label} /> : null}
          {progress?.done ? <RunProgressLine progress={progress.done} /> : null}
          {elapsed ? <p className="text-muted-foreground" role="status">{words.runningFor(elapsed)}</p> : null}
          {progress?.signedIn ? <p className="text-muted-foreground" role="status">{words.signedIn}</p> : null}
          {collected?.length ? (
            <div className="rr-g-contents" data-testid="collected-kinds">
              <RowGroup label={outcome.collectedLabel ?? words.copied}>
                {collected.map((kind) => (
                  <Row
                    href={dashboardRoutes.stream(connectionId, kind.stream)}
                    key={kind.stream}
                    label="arrived"
                    name={kind.label}
                    second={<span className="rr-g-value">{recordCountLabel(kind.count)}</span>}
                  />
                ))}
              </RowGroup>
            </div>
          ) : null}
          {askNow ? <p>{askNow.sentence}</p> : null}
          {askNow?.question ? <RowGroup label={words.tryAsking}><QuestionRow question={askNow.question} /></RowGroup> : null}
          {missing?.length ? (
            <RowGroup label={words.missing}>
              {missing.map((gap) => <Row key={gap.stream ?? ""} label="missing" name={gap.label} second={gap.message} />)}
            </RowGroup>
          ) : null}
          {notCopied?.length ? (
            <RowGroup label={words.notIncluded}>
              {notCopied.map((limit) => <Row key={limit.sentence} name={limit.label} second={limit.sentence} />)}
            </RowGroup>
          ) : null}
          {outcome.note ? <p className="text-muted-foreground">{outcome.note}</p> : null}
          {afterNote}
          {retryFailed ? <p role="alert">{words.retryFailed}</p> : null}
          <div className="rr-g-buttons">
            {outcome.primary ? (
              <PrimaryButton connectionId={connectionId} primary={outcome.primary} resumeAction={resumeAction} retryAction={retryAction} />
            ) : null}
            {outcome.secondary ? <LinkButton link={outcome.secondary} primary={false} /> : null}
            {outcome.tertiary ? <LinkButton link={outcome.tertiary} primary={false} /> : null}
            {progress?.runId ? <StopCopying intent="copy" name={name} preview={preview} runId={progress.runId} /> : null}
          </div>
          {outcome.technical ? <TechnicalDetailsLink href={outcome.technical.href} /> : null}
          {below}
        </div>
      </ConnectTask>
    </div>
  );
}
