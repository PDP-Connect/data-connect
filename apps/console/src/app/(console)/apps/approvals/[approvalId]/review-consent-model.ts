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
import { approvalBreadth, approvalHeldDataDisclosure, approvalHeadlineName, approvalRetention, approvalSentenceName, approvalSelectionLimits, approvalServerPurpose, approvalTimeLimits, humanizeFieldLabel, unknownAppName } from "@pdpp/display";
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
  const limits: Record<string, string> = {};
  const sources: ConsentSourceModel[] = groups.map((account, position) => {
    const key = account ? `${artifact.source.id}#${account}` : artifact.source.id;
    const streams = (account
      ? artifact.resolved_streams.filter((stream) => stream.instance_ids.includes(account))
      : artifact.resolved_streams
    ).map((stream) => {
      const model = streamModel(key, stream, display);
      limits[model.id] = [
        approvalSelectionLimits(stream, display?.fieldCounts?.[stream.name]),
        ...approvalTimeLimits(stream.time_constraint, {
          ...display?.timeTerms?.[stream.name],
          continuous: artifact.access_mode === "continuous",
        }),
      ].filter(Boolean).join(" ");
      return model;
    });
    const connectionId = account ?? accountIds[0] ?? null;
    // Join the label to its account by id, never by position: display order
    // need not match stream order. Legacy entries carrying no id at all keep
    // the positional join only for a single account group, where position
    // cannot name the wrong account; with several groups and no id match,
    // the label is dropped instead of guessed.
    const accounts = display?.accounts ?? [];
    const byId = accounts.find((entry) => typeof entry === "object" && entry !== null && entry.connectionId === connectionId) ?? null;
    const positional = accounts[position];
    const stored = byId ?? (groups.length === 1 && !(typeof positional === "object" && positional !== null && positional.connectionId) ? positional : null);
    const savedName = typeof stored === "string" ? stored : stored?.name;
    const savedLabel = typeof stored === "object" ? stored?.accountLabel : undefined;
    const prefix = `${display?.sourceName || sourceName} · `;
    // The request lists only the accounts it covers. Only use a label supplied by the server.
    const accountLabel = savedLabel || (savedName?.startsWith(prefix) ? savedName.slice(prefix.length) : "");
    const presentationName = (typeof stored === "object" ? stored?.presentationName : undefined)
      || (accountLabel ? `${sourceName} · ${accountLabel}` : sourceName);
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
      ...(input.client?.cannot_renew ? { cannotRenew: true } : {}),
      trust,
    },
    grantExpiry: { defaultId: "fixed", options: [] },
    purpose: {
      code: artifact.purpose_code,
      ...(artifact.purpose_set_by === "server"
        ? { authorship: "server" as const, declared: false, statement: approvalServerPurpose(sentenceName, artifact.purpose_description ?? artifact.purpose_code) }
        : { declared: true }),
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
