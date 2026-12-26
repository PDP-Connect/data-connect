// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "../../../components/pending-button.tsx";
import { IcInput, IcTimestamp } from "@pdpp/brand-react";
import { approvalHeadline, approvalLabels, couldNotCheckWhy, formatRelative, humanizeFieldLabel, unreadableReturnPlace } from "@pdpp/display";
import Link from "next/link";
import { appSourceName, pendingApprovalAppName, type AppSourceNamer } from "../../app-access.ts";
import { ConnectorDetailsNotice } from "../../connector-details-notice.tsx";
import { ConnectorMark } from "@/app/(console)/components/connector-mark.tsx";
import { buttonClass } from "../../../components/button.tsx";
import { withConsentStreamPresentation } from "@/components/consent-screen/consent-stream-presentation.ts";
import type { ConnectorManifest } from "../../../lib/rs-client.ts";
import { ConsentScreen } from "@/components/consent-screen/consent-screen-client.tsx";
import { BATCH_ARTIFACT_VERSION, reviewedConsent, type ConnectorIconMap } from "./review-consent-model.ts";
import { navTrail } from "../../../components/navigation-trail.ts";
import { TaskPage, TechnicalPage } from "@/app/(console)/components/page-kinds.tsx";
import { RowGroup } from "@/app/(console)/components/row.tsx";
import { StateMark } from "@/app/(console)/components/state-mark.tsx";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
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
import { OWNER_DEVICE_READS, pendingClientHeadlineName, pendingClientIdentity } from "../../app-access-words.ts";
import { dayAtTime, personDate, personTime } from "../../../history/day-cut.ts";
import { safeHref } from "../../safe-href.ts";
import type { PersonDateSettings } from "../../../history/person-date-context.tsx";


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
          <dl className="pdpp-caption rr-g-label-value-grid break-words mt-1 grid gap-x-4 gap-y-1 text-muted-foreground">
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

function SingleArtifactFacts({ artifact, connectorIcons, nameSource }: { artifact: SingleConsentApprovalArtifact; connectorIcons: ConnectorIconMap; nameSource: AppSourceNamer }) {
  const display = artifact.client.client_display ?? {};
  return (
    <>
      <section aria-labelledby="artifact-authority" className="mb-8">
        <h2 className="pdpp-title" id="artifact-authority">
          Reviewed authority
        </h2>
        <dl className="pdpp-body rr-g-label-value-grid break-words mt-3 grid gap-x-6 gap-y-2">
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
          <dd>{artifact.purpose_description ?? artifact.purpose_code}{artifact.purpose_set_by === "server" ? " (set by DataConnect; the app did not state one)" : ""}</dd>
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
          {approvalLabels.types}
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
        <dl className="pdpp-body rr-g-label-value-grid break-words mt-3 grid gap-x-6 gap-y-2">
          <dt className="text-muted-foreground">Artifact version</dt>
          <dd>{artifact.version}</dd>
          <dt className="text-muted-foreground">Subject</dt>
          <dd>{artifact.subject.id}</dd>
          <dt className="text-muted-foreground">Client</dt>
          <dd>{pendingApprovalAppName(artifact.client.client_display?.name, "") || artifact.client.client_id}</dd>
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
          <dl className="pdpp-body rr-g-label-value-grid break-words mt-3 grid gap-x-6 gap-y-2">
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
      <pre className="mt-3 whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-3 text-xs">
        {JSON.stringify(artifact, null, 2)}
      </pre>
    </section>
  );
}

export function ApprovalReview({
  approveAction,
  confirm = false,
  denyAction,
  detail,
  error,
  technical = false,
  client,
  identityUnreadable = false,
  connectorDetailsUnavailable = false,
  connectorIcons = {},
  connectorManifests = [],
  nameSource = appSourceName,
  now,
  canAllow = true,
  requestedApprovalId,
  listedRequest,
  person,
}: {
  approveAction: (formData: FormData) => void | Promise<void>;
  /** Owner-device requests only: whether the owner has already pressed Allow once. */
  confirm?: boolean;
  denyAction: (formData: FormData) => void | Promise<void>;
  detail: ApprovalReviewData;
  error?: string;
  technical?: boolean;
  /** Who is asking, from the approvals list; absent when that read failed. */
  client?: PendingApprovalClient | null;
  /** The page could not check who is asking (requestIdentityUnreadable): no name or address is presented as checked. */
  identityUnreadable?: boolean;
  connectorDetailsUnavailable?: boolean;
  connectorIcons?: ConnectorIconMap;
  connectorManifests?: readonly ConnectorManifest[];
  nameSource?: AppSourceNamer;
  now: number;
  /** False when the exact request could not be confirmed for allowing it. */
  canAllow?: boolean;
  /** The id of the opened request and kind evidence from the separately loaded approvals list. */
  requestedApprovalId?: string;
  listedRequest?: Pick<ApprovalReviewData, "approval_id" | "kind"> | null;
  /** The language and zone the request page is written in. */
  person: PersonDateSettings;
}) {
  const denyApprovalId = requestedApprovalId ?? (canAllow ? detail.approval_id : undefined);
  const reviewHref = `/apps/approvals/${encodeURIComponent(denyApprovalId ?? detail.approval_id)}`;
  const technicalHref = `${reviewHref}?technical=1`;
  const denyKind = listedRequest?.approval_id === denyApprovalId ? listedRequest?.kind
    : detail.approval_id === denyApprovalId ? detail.kind : undefined;
  const mismatchNotice = (
    <p role="alert">
      <StateMark tone="attention">We can’t confirm which request this is, so it can’t be allowed here.{denyKind ? " You can say no." : " Try again or go back to requests."}</StateMark> <TryAgain />
    </p>
  );
  const denyForm = denyApprovalId && denyKind ? (
    <form action={denyAction}>
      <input name="approval_id" type="hidden" value={denyApprovalId} />
      <input name="kind" type="hidden" value={denyKind} />
      <input name="deny_confirmation" type="hidden" value="yes" />
      <PendingButton tone="outlined" size="large" type="submit" pendingLabel="Working…">{approvalLabels.deny}</PendingButton>
    </form>
  ) : <Link className={buttonClass({ size: "large" })} href="/apps">Back</Link>;
  if (detail.kind === "consent") {
    if (technical) {
      return (
        <TechnicalPage title="Approval technical details" trail={navTrail("/apps", { href: reviewHref, label: "Review request" })}>
          <ConsentFacts artifact={detail.approval_review} connectorIcons={connectorIcons} nameSource={nameSource} />
          {identityUnreadable ? <p>{couldNotCheckWhy}</p> : null}
          {client?.registered_at && Number.isFinite(Date.parse(client.registered_at)) ? (
            <p>Registered {formatRelative(client.registered_at, now, person)}</p>
          ) : null}
          {unreadableReturnPlace(client?.return_host) ? <p>Return host as sent: <bdi>{unreadableReturnPlace(client?.return_host)}</bdi></p> : null}
          <ExactArtifactJson artifact={detail.approval_review} />
        </TechnicalPage>
      );
    }
    // One design for choosing and reviewing: a single-source request is the consent screen in review
    // mode (the choices are fixed). review-consent-model.ts maps the saved review onto its model.
    const reviewed = reviewedConsent({ client, connectorIcons, detail, identityUnreadable, nameSource });
    if (reviewed) {
      if (!canAllow) {
        return (
          <>
            {connectorDetailsUnavailable ? <ConnectorDetailsNotice /> : null}
            {mismatchNotice}
            {denyForm}
          </>
        );
      }
      return (
        <>
          {connectorDetailsUnavailable ? <ConnectorDetailsNotice /> : null}
          <ConsentScreen
            model={withConsentStreamPresentation(reviewed.model, connectorManifests)}
            review={{
              approveAction,
              denyAction,
              facts: reviewed.facts,
              failed: error ? "This request could not be updated. Review it again before trying." : undefined,
              technicalHref,
            }}
          />
        </>
      );
    }
  }
  const givenName = detail.kind === "consent" ? client?.display_name ?? detail.approval_review.client.client_display?.name : client?.display_name;
  const appName = pendingApprovalAppName(givenName, "This app");
  const identity = pendingClientIdentity(givenName ?? null, client, identityUnreadable);
  const artifact = detail.kind === "consent" ? detail.approval_review : undefined;
  const sources = artifact?.version === BATCH_ARTIFACT_VERSION ? artifact.sources.map(({ source }) => source) : [];
  const sourceNames = sources.map((source) => nameSource(source) || "this data source");
  // A batch request keeps its hand-off to the hosted page, where each source is chosen.
  // An owner-device request is allowed by typing the code the device shows; the server accepts the approval only
  // when that code is the one of this exact request. When the page cannot tie what it shows to this request, the
  // owner can still say no.
  const decisionControl = detail.kind === "consent" ? (
    !canAllow ? (
      <div className="rr-g-stack">
        {mismatchNotice}
        <div className="rr-g-buttons">{denyForm}</div>
      </div>
    ) : (
    <>
      <p>Open this request in the hosted approval page to choose which data sources to share.</p>
      <a className={buttonClass({ tone: "outlined" })} href={hostedApprovalHref(detail.approval_id)}>
        Review what to share
      </a>
    </>
    )
  ) : (
    <div className="rr-g-stack">
      {detail.kind === "owner_device" && !canAllow ? mismatchNotice : null}
      {confirm && canAllow ? <p>{appName} will be able to {OWNER_DEVICE_READS}.</p> : null}
      <div className="rr-g-buttons">
        {!canAllow ? null : confirm ? (
          <form action={approveAction}>
            <input name="approval_confirmation" type="hidden" value="approve" />
            <input name="approval_id" type="hidden" value={detail.approval_id} />
            <input name="kind" type="hidden" value={detail.kind} />
            {detail.kind === "owner_device" ? (
              <label>
                Code shown on your device
                <IcInput autoComplete="off" name="typed_code" required type="text" />
              </label>
            ) : null}
            <PendingButton tone="filled" size="large" type="submit" pendingLabel="Working…">
              {approvalLabels.allow}
            </PendingButton>
          </form>
        ) : (
          <Link className={buttonClass({ size: "large", tone: "filled" })} href={`${reviewHref}?confirm=1`}>{approvalLabels.allow}</Link>
        )}
        {confirm && canAllow ? (
          <a className={buttonClass({ size: "large" })} href={reviewHref}>Back</a>
        ) : (
          denyForm
        )}
      </div>
    </div>
  );
  return (
    <TaskPage
      submit={decisionControl}
      technical={artifact ? technicalHref : undefined}
      title={detail.kind === "consent" ? approvalHeadline(pendingClientHeadlineName(givenName ?? null, client, identityUnreadable), sourceNames) : `${appName} wants full access to your data`}
    >
      {error ? (
        <p role="alert">
          <StateMark tone="attention">
            {detail.kind === "owner_device"
              ? "This request could not be allowed. Check that the code is the one your device shows."
              : "This request could not be updated. Review it again before trying."}
          </StateMark>
        </p>
      ) : null}
      {connectorDetailsUnavailable ? <ConnectorDetailsNotice /> : null}
      {detail.kind === "consent" ? (
        <RowGroup label={approvalLabels.identity}>
          <p><bdi>{identity.title}</bdi></p>
          {identity.address ? <p><bdi>{identity.address}</bdi></p> : null}
          {identity.warning ? <p><StateMark tone="attention">{identity.warning}</StateMark></p> : null}
        </RowGroup>
      ) : (
        <RowGroup label="Full access">
          <p>Allowing this lets it read and manage all your data in DataConnect, as you.</p>
          <p><bdi>{identity.title}</bdi></p>
          {identity.address ? <p><bdi>{identity.address}</bdi></p> : null}
          {identity.warning ? <p><StateMark tone="attention">{identity.warning}</StateMark></p> : null}
          <p>App id: {detail.client_id}</p>
          <p>To allow it, you will type the code your device shows.</p>
          <p>Asked <IcTimestamp value={detail.created_at} />.</p>
          <p>Request expires {dayAtTime(personDate(detail.expires_at, person.zone, person.language, now), personTime(detail.expires_at, person.zone, person.language))}.</p>
        </RowGroup>
      )}
    </TaskPage>
  );
}
