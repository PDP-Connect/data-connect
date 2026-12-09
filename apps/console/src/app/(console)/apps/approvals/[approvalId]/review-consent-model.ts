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
import { connectionAccountLabels, approvalBreadth, approvalRetention, approvalSelectionLimits, formatRelative, humanizeFieldLabel } from "@pdpp/display";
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
import type { PersonDateSettings } from "../../../history/person-date-context.tsx";
import { TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";

export type ConnectorIconMap = Readonly<Record<string, ConnectorIconLike | null | undefined>>;

export interface ReviewedConsentInput {
  readonly client?: PendingApprovalClient | null;
  /** True when the approvals list could not be read, as opposed to the request not being on it. */
  readonly clientUnreadable?: boolean;
  readonly connectorIcons: ConnectorIconMap;
  readonly detail: ConsentApprovalReview;
  readonly nameSource: AppSourceNamer;
  readonly now?: number;
  /** The language and zone the request wrote its dates in; the time a request registered is said in them. */
  readonly person: PersonDateSettings;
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

/** Who a request that gave no name comes from, after the parts the screen already says elsewhere. */
function askingNote(client: PendingApprovalClient | null | undefined, unreadable: boolean, now: number, person: PersonDateSettings): string {
  const registered = client?.registered_at ? formatRelative(client.registered_at, now, person) : "";
  const when = registered && registered !== TIME_NOT_AVAILABLE ? `registered ${registered}` : "";
  return [when, unreadable && !client ? "Could not check who is asking." : ""].filter(Boolean).join(" · ");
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
  const now = input.now ?? Date.now();
  const appName = pendingApprovalAppName(
    input.client?.display_name ?? artifact.client.client_display?.name,
    "This app"
  );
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
    };
  });
  const fallback = connectionAccountLabels(savedAccounts.filter(account => account.accountLabel === undefined));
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
    const accountLabel = savedAccounts[position]?.accountLabel ?? fallback.get(account ?? accountIds[0] ?? "") ?? "";
    return {
      account: accountLabel,
      accountLabel,
      connectionId: account ?? accountIds[0] ?? null,
      connectorId: artifact.source.id,
      icon: connectorIcons[artifact.source.id] ?? null,
      id: key,
      name: sourceName,
      selectionValue: key,
      streams,
    };
  });
  const clientDisplay = artifact.client.client_display;
  const policyLinks = [
    { href: safeHref(clientDisplay?.policy_uri), label: "Privacy policy" },
    { href: safeHref(clientDisplay?.tos_uri), label: "Terms" },
  ].flatMap((link) => (link.href ? [{ href: link.href, label: link.label }] : []));
  // A verified domain the approvals list claims is not shown as verified here: this view has no
  // fetched-and-matched result for the app's client id, and a displayed URL cannot establish one.
  const checked = input.client ? { ...input.client, verified_domain: null } : input.client;
  const model: ConsentScreenModel = {
    accessMode: { supported: [artifact.access_mode], value: artifact.access_mode },
    challenge: detail.approval_id,
    client: {
      domain: null,
      id: artifact.client.client_id,
      logo: null,
      monogram: Array.from(appName)[0]?.toUpperCase() ?? "?",
      name: appName,
      policyLinks,
      returnTo: checked?.return_host ?? null,
      trust: "unverified",
    },
    grantExpiry: { defaultId: "fixed", options: [] },
    purpose: {
      code: artifact.purpose_code,
      declared: true,
      description: artifact.purpose_description ?? "",
    },
    retention: approvalRetention(appName, artifact.retention),
    reviewDigest: detail.approval_review_revision,
    sources,
  };
  return {
    facts: {
      accessMode: artifact.access_mode,
      approvalId: detail.approval_id,
      breadth: display?.allStreamsCount ? approvalBreadth(display.allStreamsCount) : "",
      askingNote: askingNote(checked, input.clientUnreadable ?? false, now, input.person),
      expiresAt: artifact.expires_at,
      limits,
      requestUri: detail.request_uri,
    },
    model,
  };
}
