// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorIconLike } from "@pdpp/brand-react";
import Link from "next/link";
import { buttonClass } from "../../../components/button.tsx";
import { PendingButton } from "../../../components/pending-button.tsx";
import { Row, RowGroup } from "../../../components/row.tsx";
import { TechnicalDetailsLink } from "../../../components/technical-details-link.tsx";
import { NO_NAME_FALLBACK } from "../../../lib/connection-display-name.ts";
import { recordCountLabel } from "../../../lib/record-count-label.ts";
import { firstSyncWords as words } from "../../../lib/source-status-words.ts";
import { ConnectTask, ConnectWorkingMark } from "../../../sources/add/connect-parts.tsx";
import { resultHref, sourceDetailHref } from "./connect-status-links.ts";
import type { FirstSyncOutcome, OutcomeLink } from "./first-sync-outcome.ts";
import { StopCopying } from "./stop-copying.tsx";

function LinkButton({ link, primary }: { link: OutcomeLink; primary: boolean }) {
  const className = buttonClass({ size: primary ? "large" : "regular", tone: primary ? "filled" : "outlined" });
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
  primary: FirstSyncOutcome["primary"];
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
      <PendingButton pendingLabel="Working…" size="large" tone="filled" type="submit">{primary.label}</PendingButton>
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
}) {
  const { collected, missing, progress } = outcome;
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
        title={outcome.title}
      >
        <div className="rr-g-stack">
          {progress ? <ConnectWorkingMark label={progress.label} /> : null}
          {progress?.signedIn ? <p className="text-muted-foreground" role="status">{words.signedIn}</p> : null}
          {collected?.length ? (
            <div className="rr-g-contents" data-testid="collected-kinds">
              <RowGroup label={words.copied}>
                {collected.map((kind) => (
                  <Row
                    href={`/sources/${encodeURIComponent(connectionId)}/${encodeURIComponent(kind.stream)}`}
                    key={kind.stream}
                    label="arrived"
                    name={kind.label}
                    second={<span className="rr-g-value">{recordCountLabel(kind.count)}</span>}
                  />
                ))}
              </RowGroup>
            </div>
          ) : null}
          {missing?.length ? (
            <RowGroup label={words.missing}>
              {missing.map((gap) => <Row key={gap.stream ?? ""} label="missing" name={gap.label} second={gap.message} />)}
            </RowGroup>
          ) : null}
          {outcome.note ? <p className="text-muted-foreground">{outcome.note}</p> : null}
          {retryFailed ? <p role="alert">{words.retryFailed}</p> : null}
          <div className="rr-g-buttons">
            <PrimaryButton connectionId={connectionId} primary={outcome.primary} resumeAction={resumeAction} retryAction={retryAction} />
            {outcome.secondary ? <LinkButton link={outcome.secondary} primary={false} /> : null}
            {progress?.runId ? <StopCopying intent="copy" name={name} preview={preview} runId={progress.runId} /> : null}
          </div>
          {outcome.technical ? <TechnicalDetailsLink href={outcome.technical.href} /> : null}
        </div>
      </ConnectTask>
    </div>
  );
}
