// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "../../../components/pending-button.tsx";
import { IcTimestamp } from "@pdpp/brand-react";
import { humanizeFieldLabel } from "@pdpp/display";
import Link from "next/link";
import { Fragment } from "react";
import { Check } from "lucide-react";
import { appSourceName, type AppSourceNamer } from "../../app-access.ts";
import { pendingClientLine } from "../../app-access-words.ts";
import { ConnectorDetailsNotice } from "../../connector-details-notice.tsx";
import { ConnectorMark } from "@/app/(console)/components/connector-mark.tsx";
import { buttonClass } from "../../../components/button.tsx";
import { TaskPage } from "@/app/(console)/components/page-kinds.tsx";
import { Row, RowGroup } from "@/app/(console)/components/row.tsx";
import { StateMark } from "@/app/(console)/components/state-mark.tsx";
import type {
  ApprovalReview as ApprovalReviewData,
  ApprovalReviewJson,
  BatchConsentApprovalArtifact,
  ConsentApprovalArtifact,
  PendingApprovalClient,
  ReviewedStreamArtifact,
  SingleConsentApprovalArtifact,
  SourceDeclarationArtifact,
} from "../../../lib/ref-client.ts";


function jsonLabel(value: ApprovalReviewJson | null | undefined): string {
  if (value === null || value === undefined) {
    return "Not provided";
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

function listLabel(values: readonly string[] | null | undefined, empty: string): string {
  return values?.length ? values.join(", ") : empty;
}

function claimsLabel(claims: { commitments: string[] } | null): string {
  return claims ? claims.commitments.join("; ") : "None";
}

export function hostedApprovalHref(approvalId: string): string {
  return `/consent?approval_id=${encodeURIComponent(approvalId)}`;
}

function safeHref(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function sourceDeclarationEvidenceLabel(sourceDeclaration: SourceDeclarationArtifact): string {
  const evidence = [`${sourceDeclaration.version} / ${sourceDeclaration.digest}`];
  if (sourceDeclaration.accepted_revision_reference) {
    evidence.push(`accepted revision ${sourceDeclaration.accepted_revision_reference}`);
  }
  if (sourceDeclaration.publisher_attribution) {
    evidence.push(
      `publisher ${sourceDeclaration.publisher_attribution.id} (${sourceDeclaration.publisher_attribution.status})`
    );
  }
  if (sourceDeclaration.resource_authority) {
    const authority =
      sourceDeclaration.resource_authority.status === "verified"
        ? `${sourceDeclaration.resource_authority.status}: ${sourceDeclaration.resource_authority.authority_binding}`
        : sourceDeclaration.resource_authority.status;
    evidence.push(`resource authority ${authority}`);
  }
  return evidence.join("; ");
}

function DisplayLink({ label, value }: { label: string; value: string | null | undefined }) {
  if (!value) {
    return null;
  }
  const href = safeHref(value);
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd>
        {href ? (
          <a className="underline-offset-2 hover:underline" href={href}>
            {value}
          </a>
        ) : (
          <span>{value}</span>
        )}
      </dd>
    </>
  );
}

function StreamFacts({ streams }: { streams: readonly ReviewedStreamArtifact[] }) {
  return (
    <ul className="mt-3 list-disc space-y-3 pl-5">
      {streams.map((stream) => (
        <li key={`${stream.name}:${stream.instance_ids.join(",")}`}>
          <span className="font-medium">{humanizeFieldLabel(stream.name)}</span>
          <dl className="pdpp-caption mt-1 grid gap-x-4 gap-y-1 text-muted-foreground sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt>Instance IDs</dt>
            <dd>{listLabel(stream.instance_ids, "No closed instance ids")}</dd>
            <dt>Fields</dt>
            <dd>{listLabel(stream.fields, "All fields")}</dd>
            <dt>Resources</dt>
            <dd>{listLabel(stream.resources, "All records")}</dd>
            <dt>Time</dt>
            <dd>
              {stream.time_constraint
                ? `${stream.time_constraint.field}: ${stream.time_constraint.since ?? "beginning"} to ${
                    stream.time_constraint.until ?? "open-ended"
                  }`
                : "No time limit"}
            </dd>
          </dl>
        </li>
      ))}
    </ul>
  );
}

type ConnectorIconMap = Readonly<Record<string, import("@pdpp/brand-react").ConnectorIconLike | null | undefined>>;

function SingleArtifactFacts({ artifact, connectorIcons, nameSource }: { artifact: SingleConsentApprovalArtifact; connectorIcons: ConnectorIconMap; nameSource: AppSourceNamer }) {
  const display = artifact.client.client_display ?? {};
  return (
    <>
      <section aria-labelledby="artifact-authority" className="mb-8">
        <h2 className="pdpp-title" id="artifact-authority">
          Reviewed authority
        </h2>
        <dl className="pdpp-body mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt className="text-muted-foreground">Artifact version</dt>
          <dd>{artifact.version}</dd>
          <dt className="text-muted-foreground">Subject</dt>
          <dd>{artifact.subject.id}</dd>
          <dt className="text-muted-foreground">Client</dt>
          <dd>
            {display.name ?? artifact.client.client_id} ({artifact.client.client_id},{" "}
            {artifact.client.registration_mode})
          </dd>
          <DisplayLink label="Registered site" value={display.uri} />
          <DisplayLink label="App policy" value={display.policy_uri} />
          <DisplayLink label="Terms" value={display.tos_uri} />
          <dt className="text-muted-foreground">Data source</dt>
          <dd>
            {artifact.source.kind === "connector" ? (
              <ConnectorMark
                spacing="after"
                sourceId={artifact.source.id}
                icon={connectorIcons[artifact.source.id]}
                name={nameSource(artifact.source) ?? artifact.source.id}
              />
            ) : null}
            {nameSource(artifact.source) ?? "Data source not available"}
          </dd>
          <dt className="text-muted-foreground">Source declaration</dt>
          <dd>{sourceDeclarationEvidenceLabel(artifact.source_declaration)}</dd>
          <dt className="text-muted-foreground">Client claims</dt>
          <dd>{claimsLabel(artifact.client_claims)}</dd>
          <dt className="text-muted-foreground">Selection preset</dt>
          <dd>{artifact.selection_preset ?? "None"}</dd>
          <dt className="text-muted-foreground">Purpose</dt>
          <dd>{artifact.purpose_description ?? artifact.purpose_code}</dd>
          <dt className="text-muted-foreground">Access mode</dt>
          <dd>{artifact.access_mode}</dd>
          <dt className="text-muted-foreground">Retention</dt>
          <dd>{jsonLabel(artifact.retention as ApprovalReviewJson | null)}</dd>
          <dt className="text-muted-foreground">Access ends</dt>
          <dd>{artifact.expires_at ? <IcTimestamp value={artifact.expires_at} /> : "No expiry in artifact"}</dd>
        </dl>
      </section>
      <section aria-labelledby="resolved-streams" className="mb-8">
        <h2 className="pdpp-title" id="resolved-streams">
          Kinds of records
        </h2>
        <StreamFacts streams={artifact.resolved_streams} />
      </section>
    </>
  );
}

function BatchArtifactFacts({ artifact, connectorIcons, nameSource }: { artifact: BatchConsentApprovalArtifact; connectorIcons: ConnectorIconMap; nameSource: AppSourceNamer }) {
  return (
    <>
      <section aria-labelledby="batch-authority" className="mb-8">
        <h2 className="pdpp-title" id="batch-authority">
          Reviewed batch authority
        </h2>
        <dl className="pdpp-body mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt className="text-muted-foreground">Artifact version</dt>
          <dd>{artifact.version}</dd>
          <dt className="text-muted-foreground">Subject</dt>
          <dd>{artifact.subject.id}</dd>
          <dt className="text-muted-foreground">Client</dt>
          <dd>{artifact.client.client_display?.name ?? artifact.client.client_id}</dd>
          <dt className="text-muted-foreground">Approved source indexes</dt>
          <dd>{artifact.approved_source_indexes.join(", ") || "None"}</dd>
          <dt className="text-muted-foreground">Source narrowing</dt>
          <dd>{jsonLabel(artifact.source_narrowing as ApprovalReviewJson)}</dd>
          <dt className="text-muted-foreground">Access ends</dt>
          <dd>{artifact.expires_at ? <IcTimestamp value={artifact.expires_at} /> : "No expiry in artifact"}</dd>
        </dl>
      </section>
      {artifact.sources.map((source) => (
        <section aria-labelledby={`source-${source.index}`} className="mb-8" key={source.index}>
          <h2 className="pdpp-title" id={`source-${source.index}`}>
            Data source {source.index}
          </h2>
          <dl className="pdpp-body mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt className="text-muted-foreground">Data source</dt>
            <dd>
              {source.source.kind === "connector" ? (
                <ConnectorMark
                  spacing="after"
                  sourceId={source.source.id}
                  icon={connectorIcons[source.source.id]}
                  name={nameSource(source.source) ?? source.source.id}
                />
              ) : null}
              {nameSource(source.source) ?? "Data source not available"}
            </dd>
            <dt className="text-muted-foreground">Source declaration</dt>
            <dd>{sourceDeclarationEvidenceLabel(source.source_declaration)}</dd>
            <dt className="text-muted-foreground">Client claims</dt>
            <dd>{claimsLabel(source.client_claims)}</dd>
            <dt className="text-muted-foreground">Selection preset</dt>
            <dd>{source.selection_preset ?? "None"}</dd>
            <dt className="text-muted-foreground">Purpose</dt>
            <dd>{source.purpose_description ?? source.purpose_code}</dd>
            <dt className="text-muted-foreground">Access mode</dt>
            <dd>{source.access_mode}</dd>
            <dt className="text-muted-foreground">Retention</dt>
            <dd>{jsonLabel(source.retention as ApprovalReviewJson | null)}</dd>
          </dl>
          <StreamFacts streams={source.resolved_streams} />
        </section>
      ))}
    </>
  );
}

function ConsentFacts({ artifact, connectorIcons, nameSource }: { artifact: ConsentApprovalArtifact; connectorIcons: ConnectorIconMap; nameSource: AppSourceNamer }) {
  if (artifact.version === "reference.batch-approval-review.v1") {
    return <BatchArtifactFacts artifact={artifact} connectorIcons={connectorIcons} nameSource={nameSource} />;
  }
  return <SingleArtifactFacts artifact={artifact} connectorIcons={connectorIcons} nameSource={nameSource} />;
}

function ExactArtifactJson({ artifact }: { artifact: ConsentApprovalArtifact }) {
  return (
    <section aria-labelledby="exact-artifact" className="mb-8">
      <h2 className="pdpp-title" id="exact-artifact">
        Exact reviewed artifact
      </h2>
      <pre className="mt-3 overflow-auto rounded-md border border-border bg-muted/40 p-3 text-xs">
        {JSON.stringify(artifact, null, 2)}
      </pre>
    </section>
  );
}

export function ApprovalReview({
  approveAction,
  confirm,
  denyAction,
  detail,
  error,
  client,
  clientUnreadable = false,
  connectorDetailsUnavailable = false,
  connectorIcons = {},
  nameSource = appSourceName,
}: {
  approveAction: (formData: FormData) => void | Promise<void>;
  confirm: boolean;
  denyAction: (formData: FormData) => void | Promise<void>;
  detail: ApprovalReviewData;
  error?: string;
  /** Who is asking, from the approvals list; absent when that read failed. */
  client?: PendingApprovalClient | null;
  /** True when the approvals list could not be read, as opposed to the request not being on it. */
  clientUnreadable?: boolean;
  connectorDetailsUnavailable?: boolean;
  connectorIcons?: ConnectorIconMap;
  nameSource?: AppSourceNamer;
}) {
  const reviewHref = `/grants/approvals/${encodeURIComponent(detail.approval_id)}`;
  const artifact = detail.kind === "consent" ? detail.approval_review : undefined;
  const isBatch = artifact?.version === "reference.batch-approval-review.v1";
  const appName = detail.kind === "consent" ? detail.approval_review.client.client_display?.name?.trim() || "This app" : "This app";
  const sources = artifact
    ? artifact.version === "reference.batch-approval-review.v1"
      ? artifact.sources.map((source) => ({ key: String(source.index), source: source.source, streams: source.resolved_streams }))
      : [{ key: "0", source: artifact.source, streams: artifact.resolved_streams }]
    : [];
  const what = sources.flatMap(({ source }) => nameSource(source) ?? []).join(", ") || "your data";
  const site = safeHref(artifact?.client.client_display?.uri);
  // What the request itself carries, in the words the app's own page uses after approval
  // (grants/app-access-words.ts): whether DataConnect could confirm who runs the app, and for how long.
  // Confirmed means the app's client id is an https address DataConnect fetched and matched (the same
  // rule the app list applies after approval, reference-implementation/lib/app-access.ts).
  // This view has no fetched-and-matched result; a displayed URL cannot establish it, so a domain the list
  // projection claims is not shown as verified here.
  const verified = artifact ? false : null;
  const checkedClient = client && verified === false ? { ...client, verified_domain: null } : client;
  const askingLine = checkedClient
    ? pendingClientLine(checkedClient)
    : [
        site ? new URL(site).host : "",
        verified === false ? "Not verified." : "",
        clientUnreadable ? "Could not check who is asking." : "",
      ]
        .filter(Boolean)
        .join(" · ");
  const howLong = artifact
    ? artifact.expires_at
      ? <>Access ends <IcTimestamp value={artifact.expires_at} />.</>
      : "Access lasts until you remove it."
    : null;
  let decisionControl = (
    <div className="rr-g-stack">
      <p className="rr-g-second">If you don't allow it, {appName} will not get access to your data.</p>
      <div className="rr-g-buttons">
        <Link className={buttonClass({ size: "large", tone: "filled" })} href={`${reviewHref}?confirm=1`}>Allow</Link>
        <form action={denyAction}>
          <input name="approval_id" type="hidden" value={detail.approval_id} />
          <input name="kind" type="hidden" value={detail.kind} />
          <input name="deny_confirmation" type="hidden" value="yes" />
          <PendingButton tone="outlined" size="large" type="submit" pendingLabel="Working…">Don't allow</PendingButton>
        </form>
      </div>
    </div>
  );
  if (confirm) {
    decisionControl = (
      <form action={approveAction} className="rr-g-stack">
        <p>
          {detail.kind === "consent" ? `${appName} will be able to read ${what}. It keeps what it has already read if you remove access later.` : `${appName} will be able to control this device.`}
        </p>
        <input name="approval_confirmation" type="hidden" value="approve" />
        <input name="approval_id" type="hidden" value={detail.approval_id} />
        <input name="kind" type="hidden" value={detail.kind} />
        {detail.kind === "consent" ? (
          <>
            <input name="request_uri" type="hidden" value={detail.request_uri} />
            <input name="approval_review_revision" type="hidden" value={detail.approval_review_revision} />
          </>
        ) : null}
        <div className="rr-g-buttons">
          <PendingButton tone="filled" size="large" aria-label={`Allow ${appName}`} type="submit" pendingLabel="Working…">
            Allow
          </PendingButton>
          <a className={buttonClass({ size: "large" })} href={reviewHref}>
            Back
          </a>
        </div>
      </form>
    );
  }
  if (detail.kind === "consent" && isBatch) {
    decisionControl = (
      <>
        <p>Open this request in the hosted approval page to choose which data sources to share.</p>
        <a className={buttonClass({ tone: "outlined" })} href={hostedApprovalHref(detail.approval_id)}>
          Review what to share
        </a>
      </>
    );
  }

  return (
    <TaskPage
      submit={decisionControl}
      technicalFold={artifact ? <><ConsentFacts artifact={artifact} connectorIcons={connectorIcons} nameSource={nameSource} /><ExactArtifactJson artifact={artifact} /></> : undefined}
      title={detail.kind === "consent" ? `${appName} wants to read ${what}` : `${appName} wants control of this device`}
    >
      {error ? (
        <p role="alert">
          <StateMark tone="attention">This request could not be updated. Review it again before trying.</StateMark>
        </p>
      ) : null}
      {connectorDetailsUnavailable ? <ConnectorDetailsNotice /> : null}
      {artifact ? (
        <div>
          <RowGroup label="Who is asking">
            <Row name={appName} second={askingLine || undefined} />
            {verified === false ? <p><StateMark tone="attention" className="rr-g-state--sentence">DataConnect could not confirm who runs this app. Allow it only if you started this from the app yourself.</StateMark></p> : null}
          </RowGroup>
          <RowGroup label="Kinds of records">
            {sources.map(({ key, source, streams }) => (
              <Fragment key={key}>
                <Row
                  mark={source.kind === "connector" ? <ConnectorMark sourceId={source.id} icon={connectorIcons[source.id]} name={nameSource(source) ?? source.id} /> : undefined}
                  name={nameSource(source) ?? "Data source not available"}
                />
                {streams.map(stream => <Row key={stream.name} mark={<Check aria-hidden="true" className="rr-g-icon" />} name={humanizeFieldLabel(stream.name)} />)}
              </Fragment>
            ))}
          </RowGroup>
          <RowGroup label="For how long">
            <p>{howLong}</p>
          </RowGroup>
        </div>
      ) : (
        <RowGroup label="Owner device control">
          <p>This request authorizes control of the owner's device. There is no data access to review.</p>
          <p>Request expires at {detail.kind === "owner_device" ? <IcTimestamp value={detail.expires_at} /> : null}.</p>
        </RowGroup>
      )}
    </TaskPage>
  );
}
