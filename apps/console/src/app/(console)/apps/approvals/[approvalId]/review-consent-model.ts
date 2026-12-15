// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Maps a pending request's saved review onto the consent screen's model, so the page that reviews a
 * request and the page that picks what to share are one design (ConsentScreen, review mode).
 *
 * Nothing here decides what is granted. Every fact the review carries must reach the screen: the
 * exact resolved fields, resources and date limits per kind, the account each kind comes from, the
 * app's claim and retention promise, the access length, and the review revision the decision is bound
 * to. `review-consent-model.test.ts` fails when a mapped fact is dropped.
 */

import type { ConnectorIconLike } from "@pdpp/brand-react";
import { connectionAccountLabels, connectionPresentationNames, approvalBreadth, approvalHeldDataDisclosure, approvalHeadlineName, approvalRetention, approvalSentenceName, approvalSelectionLimits, humanizeFieldLabel, unknownAppName } from "@pdpp/display";
import type {
  ConsentReviewFacts,
  ConsentScreenModel,
  ConsentSourceModel,
  ConsentStreamModel,
} from "../../../../../components/consent-screen/consent-screen-model.ts";
import { type AppSourceNamer, pendingApprovalAppName } from "../../app-access.ts";
import type {
  ConsentApprovalReview,
  PendingApprovalClient,
  ReviewedStreamArtifact,
  SingleConsentApprovalArtifact,
} from "../../../lib/ref-client.ts";
import { safeHref } from "../../safe-href.ts";

export type ConnectorIconMap = Readonly<Record<string, ConnectorIconLike | null | undefined>>;

export interface ReviewedConsentInput {
  readonly client?: PendingApprovalClient | null;
  /** True when the approvals list could not be read, as opposed to the request not being on it. */
  /** The page could not check who is asking (see requestIdentityUnreadable). */
  readonly identityUnreadable?: boolean;
  readonly connectorIcons: ConnectorIconMap;
  readonly detail: ConsentApprovalReview;
  readonly nameSource: AppSourceNamer;
  readonly now?: number;
}

export interface ReviewedConsent {
  readonly facts: ConsentReviewFacts;
  readonly model: ConsentScreenModel;
}

export const SINGLE_ARTIFACT_VERSION = "reference.approval-review.v1";
export const BATCH_ARTIFACT_VERSION = "reference.batch-approval-review.v1";

export function singleArtifact(detail: ConsentApprovalReview): SingleConsentApprovalArtifact | null {
  return detail.approval_review.version === SINGLE_ARTIFACT_VERSION ? detail.approval_review : null;
}

function streamModel(
  sourceKey: string,
  stream: ReviewedStreamArtifact,
  display: ConsentApprovalReview["consent_display"]
): ConsentStreamModel {
  const id = `${sourceKey}:${stream.name}`;
  return {
    fields: stream.fields.map((name) => ({ label: humanizeFieldLabel(name), name, required: false })),
    fieldsTotal: display?.fieldCounts?.[stream.name] ?? 0,
    id,
    label: display?.streamLabels[stream.name] || humanizeFieldLabel(stream.name),
    name: stream.name,
    selected: true,
    selectionValue: id,
    sentence: "",
    ...(stream.time_constraint?.field ? { timePhrase: humanizeFieldLabel(stream.time_constraint.field) } : {}),
  };
}

/**
 * The review as the consent screen draws it. `null` when the saved review is a batch: a batch keeps
 * its hand-off to the hosted page, where each source is chosen.
 */
export function reviewedConsent(input: ReviewedConsentInput): ReviewedConsent | null {
  const { detail, connectorIcons, nameSource } = input;
  const artifact = singleArtifact(detail);
  if (!artifact) {
    return null;
  }
  const display = detail.consent_display;
  // The saved review still holds the name the request gave. That is not a successful check of who is asking, so
  // nothing on the page presents it as one.
  const givenName = input.identityUnreadable ? undefined : input.client?.display_name ?? artifact.client.client_display?.name;
  const appName = pendingApprovalAppName(givenName, "This app");
  const sourceName = nameSource(artifact.source) || display?.sourceName || "this data source";
  const accountIds = [...new Set(artifact.resolved_streams.flatMap((stream) => stream.instance_ids))];
  const groups = accountIds.length > 1 ? accountIds : [null];
  const savedAccounts = accountIds.map((id, index) => {
    const stored = display?.accounts?.[index];
    const label = typeof stored === "string" ? stored : stored?.name;
    const prefix = `${display?.sourceName || sourceName} · `;
    return {
      id,
      service: artifact.source.id,
      serviceName: sourceName,
      displayName: label?.startsWith(prefix) ? label.slice(prefix.length) : null,
      accountLabel: typeof stored === "object" ? stored?.accountLabel : undefined,
      presentationName: typeof stored === "object" ? stored?.presentationName : undefined,
    };
  });
  const fallback = connectionAccountLabels(savedAccounts.filter(account => account.accountLabel === undefined));
  const fallbackNames = connectionPresentationNames(savedAccounts.map(account => ({
    connection_id: account.id,
    connection_account_label: account.accountLabel ?? fallback.get(account.id) ?? "",
    connector_id: artifact.source.id,
    connector_display_name: sourceName,
  })));
  const limits: Record<string, string> = {};
  const sources: ConsentSourceModel[] = groups.map((account, position) => {
    const key = account ? `${artifact.source.id}#${account}` : artifact.source.id;
    const streams = (account
      ? artifact.resolved_streams.filter((stream) => stream.instance_ids.includes(account))
      : artifact.resolved_streams
    ).map((stream) => {
      const model = streamModel(key, stream, display);
      limits[model.id] = approvalSelectionLimits(stream, display?.fieldCounts?.[stream.name]);
      return model;
    });
    const connectionId = account ?? accountIds[0] ?? null;
    const accountLabel = savedAccounts[position]?.accountLabel ?? fallback.get(connectionId ?? "") ?? "";
    const presentationName = savedAccounts[position]?.presentationName ?? fallbackNames.get(connectionId ?? "")?.line ?? sourceName;
    return {
      account: accountLabel,
      accountLabel,
      connectionId,
      connectorId: artifact.source.id,
      icon: connectorIcons[artifact.source.id] ?? null,
      id: key,
      name: sourceName,
      presentationName,
      selectionValue: key,
      streams,
    };
  });
  const clientDisplay = artifact.client.client_display;
  const policyLinks = [
    { href: safeHref(clientDisplay?.policy_uri), label: "Privacy policy" },
    { href: safeHref(clientDisplay?.tos_uri), label: "Terms" },
  ].flatMap((link) => (link.href ? [{ href: link.href, label: link.label }] : []));
  // The list supplies proof. The reviewed request must identify the same metadata document host.
  const clientUrl = URL.parse(artifact.client.client_id);
  const registeredHost = artifact.client.registration_mode === "client_id_metadata_document" && clientUrl?.protocol === "https:"
    ? clientUrl.hostname.replace(/^www\./u, "")
    : null;
  const verifiedHost = registeredHost && registeredHost === input.client?.verified_domain ? registeredHost : null;
  const trust = verifiedHost ? (input.client?.set_up_on_server === true ? "verified" : "domain") : "unverified";
  const nameNotice = input.identityUnreadable || givenName?.trim() ? null : unknownAppName;
  // The retention sentence says what the app promises, so it names the app only when this server vouches for it,
  // exactly as the headline does.
  const sentenceName = approvalSentenceName(approvalHeadlineName({
    name: nameNotice ? null : appName,
    setUpOnServer: trust === "verified",
    verifiedHost: trust === "domain" ? verifiedHost : null,
    checked: !input.identityUnreadable,
  }));
  const model: ConsentScreenModel = {
    accessMode: { supported: [artifact.access_mode], value: artifact.access_mode },
    challenge: detail.approval_id,
    client: {
      domain: verifiedHost,
      id: artifact.client.client_id,
      logo: null,
      monogram: Array.from(appName)[0]?.toUpperCase() ?? "?",
      name: appName,
      nameNotice,
      policyLinks,
      returnTo: input.client?.return_host ?? null,
      trust,
    },
    grantExpiry: { defaultId: "fixed", options: [] },
    purpose: {
      code: artifact.purpose_code,
      declared: true,
      description: artifact.purpose_description ?? "",
    },
    retention: approvalRetention(sentenceName, artifact.retention),
    afterGrant: approvalHeldDataDisclosure(sentenceName),
    reviewDigest: detail.approval_review_revision,
    sources,
  };
  return {
    facts: {
      accessMode: artifact.access_mode,
      approvalId: detail.approval_id,
      breadth: display?.allStreamsCount ? approvalBreadth(display.allStreamsCount) : "",
      claimedName: input.identityUnreadable ? artifact.client.client_display?.name?.trim() || null : null,
      expiresAt: artifact.expires_at,
      identityChecked: !input.identityUnreadable,
      limits,
      requestUri: detail.request_uri,
    },
    model,
  };
}
