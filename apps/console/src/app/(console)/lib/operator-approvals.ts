// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Server-only helpers for acting on pending approvals through the existing
 * public approval routes.
 *
 * Both consent and owner-device approve/deny POST `approval_id`, the
 * non-redeemable opaque public id projected by `/_ref/approvals`. The AS
 * resolves it to the live `device_code` / `user_code` internally behind
 * the existing owner-session + CSRF gate; the dashboard never sees those
 * bearer-equivalent values.
 */
import { isThisDeviceHost } from "pdpp-reference-implementation/this-device-host";
import { describeError } from "./describe-error.ts";
import { getAsInternalUrl, referenceFetch, ReferenceServerUnreachableError, withOwnerSessionCookie } from "./owner-token.ts";
import { requireOneClickConsentApproval } from "./pending-consent-review.ts";

function readBody(res: Response): Promise<unknown> {
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return res.json();
  }
  return res.text();
}

async function readStagedConsentBody(res: Response, step: string): Promise<unknown> {
  try {
    return await readBody(res);
  } catch {
    throw new Error(`${step} returned an invalid response.`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readConsentReview(
  body: unknown,
  expectedRequestUri?: string
): { approvalReview: Record<string, unknown>; batch: boolean; requestUri: string; revision: string } {
  if (!isRecord(body)) {
    throw new Error("consent review returned a non-object response");
  }
  if (!isRecord(body.approval_review)) {
    throw new Error("consent review returned without the exact approval artifact");
  }
  if (typeof body.approval_review_revision !== "string" || !body.approval_review_revision) {
    throw new Error("consent review returned without approval_review_revision");
  }
  if (typeof body.request_uri !== "string" || !body.request_uri) {
    throw new Error("consent review returned without canonical request_uri");
  }
  if (expectedRequestUri && body.request_uri !== expectedRequestUri) {
    throw new Error("consent review returned a different request_uri");
  }
  return {
    approvalReview: body.approval_review,
    batch: body.batch === true,
    requestUri: body.request_uri,
    revision: body.approval_review_revision,
  };
}

async function fetchAs(path: string, init: RequestInit): Promise<Response> {
  try {
    return await referenceFetch(
      `${getAsInternalUrl()}${path}`,
      await withOwnerSessionCookie({
        cache: "no-store",
        ...init,
      })
    );
  } catch (err) {
    // ReferenceServerUnreachableError already threads `err` through to
    // Error's native `cause` (see its constructor in owner-token.ts); Biome's
    // syntactic check doesn't look inside a custom class to see that.
    // biome-ignore lint/style/useErrorCause: see comment above.
    throw new ReferenceServerUnreachableError(`Cannot reach authorization server at ${getAsInternalUrl()}`, err);
  }
}

/**
 * Used by the staged-request workspace (operator-grant-request) where the
 * dashboard itself initiated a PAR call and already holds the canonical
 * `request_uri` it received back. Distinct from the /_ref/approvals path,
 * which projects only the opaque `approval_id`.
 */
async function fetchConsentReview(requestUri: string) {
  const reviewResponse = await fetchAs("/consent/review", {
    body: JSON.stringify({
      request_uri: requestUri,
    }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  if (!reviewResponse.ok) {
    throw new Error(`Consent review failed (${reviewResponse.status}).`);
  }
  const reviewBody = await readStagedConsentBody(reviewResponse, "Consent review");
  const review = readConsentReview(reviewBody, requestUri);
  requireOneClickConsentApproval(review);
  return review;
}

/** The revision of the request as rendered, so Allow can be bound to what the person saw. */
export async function getConsentReviewRevision(requestUri: string): Promise<string> {
  return (await fetchConsentReview(requestUri)).revision;
}

export const REQUEST_CHANGED_MESSAGE = "The request changed since you reviewed it. Reload it before deciding.";

/** The staged draft the request page shows, in the fields the review artifact carries. */
export interface StagedRequestSnapshot {
  accessMode: string;
  clientId: string;
  connectionId: string;
  fields: string;
  purposeCode: string;
  purposeDescription: string;
  retention: string;
  retentionOnExpiry: string;
  sourceId: string;
  sourceKind: string;
  streamName: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

/**
 * Whether the fetched review is still the request the staged snapshot shows.
 * The page displays the stored draft, so a request re-staged under the same
 * request_uri with a different client, source, purpose, retention, access
 * mode, stream, pinned account, or extra scope the draft cannot express must
 * not silently adopt the new revision. Resolved fields may add the stream's
 * required fields to the ones the draft names, so those are a subset check.
 */
export function consentReviewMatchesStagedRequest(
  approvalReview: Record<string, unknown>,
  staged: StagedRequestSnapshot
): boolean {
  const client = record(approvalReview.client);
  const source = record(approvalReview.source);
  const retention = record(approvalReview.retention);
  const streams = approvalReview.resolved_streams;
  if (
    approvalReview.version !== "reference.approval-review.v1" ||
    approvalReview.ai_training_consented === true ||
    approvalReview.selection_preset != null ||
    client?.client_id !== staged.clientId ||
    source?.id !== staged.sourceId ||
    source?.kind !== staged.sourceKind ||
    approvalReview.access_mode !== staged.accessMode ||
    approvalReview.purpose_code !== staged.purposeCode ||
    (approvalReview.purpose_description ?? "") !== staged.purposeDescription ||
    retention?.max_duration !== staged.retention ||
    retention?.on_expiry !== staged.retentionOnExpiry ||
    !Array.isArray(streams) ||
    streams.length !== 1
  ) {
    return false;
  }
  const stream = record(streams[0]);
  const fields = stream?.fields;
  const instanceIds = stream?.instance_ids;
  const namedFields = staged.fields.split(",").map((field) => field.trim()).filter(Boolean);
  return (
    stream?.name === staged.streamName &&
    Array.isArray(fields) &&
    namedFields.every((field) => fields.includes(field)) &&
    (!Array.isArray(stream?.resources) || stream.resources.length === 0) &&
    stream?.time_constraint == null &&
    (!staged.connectionId ||
      (Array.isArray(instanceIds) && instanceIds.length === 1 && instanceIds[0] === staged.connectionId))
  );
}

/**
 * The revision Allow may bind to: the fetched review's, only while that
 * review still matches the staged snapshot the page shows. A mismatch is
 * reported as changed rather than adopting the unseen revision.
 */
export async function getStagedConsentReviewRevision(
  requestUri: string,
  staged: StagedRequestSnapshot
): Promise<{ changed: boolean; revision: string }> {
  const review = await fetchConsentReview(requestUri);
  return consentReviewMatchesStagedRequest(review.approvalReview, staged)
    ? { changed: false, revision: review.revision }
    : { changed: true, revision: "" };
}

export async function approveConsentRequest(
  requestUri: string,
  confirmed: boolean,
  expectedRevision: string,
  staged?: StagedRequestSnapshot
) {
  const review = await fetchConsentReview(requestUri);
  // The tick approves exactly the version that was shown. If the request was
  // re-staged since the page rendered, or no longer matches the staged
  // snapshot the page showed, refuse and let the caller re-render instead of
  // granting the newer, unseen version.
  if (
    !expectedRevision ||
    review.revision !== expectedRevision ||
    (staged && !consentReviewMatchesStagedRequest(review.approvalReview, staged))
  ) {
    throw new Error(REQUEST_CHANGED_MESSAGE);
  }

  const response = await fetchAs("/consent/approve", {
    body: JSON.stringify({
      approval_review_revision: review.revision,
      // Only the person's own tick on "This is what I want to share." makes this true; the AS refuses without it.
      confirm_reviewed_decision: confirmed,
      request_uri: review.requestUri,
    }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  if (!response.ok) {
    throw new Error(`Consent approval failed (${response.status}).`);
  }
  return readStagedConsentBody(response, "Consent approval");
}

/**
 * A refusal ends in the authorization server's redirect to the app's return address, carrying
 * `access_denied`. That redirect belongs to the person's browser, and the refusal is already recorded when
 * it is sent: following it here would contact the app from this process and report the app's page as ours.
 */
function isRefusalRedirect(response: Response): boolean {
  return response.status === 302 || response.status === 303;
}

export async function denyConsentRequest(requestUri: string) {
  const response = await fetchAs("/consent/deny", {
    body: JSON.stringify({
      request_uri: requestUri,
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
    redirect: "manual",
  });
  if (isRefusalRedirect(response)) {
    return { denied: true };
  }
  if (!response.ok) {
    throw new Error(`Consent denial failed (${response.status}).`);
  }
  return readStagedConsentBody(response, "Consent denial");
}

/**
 * The address the authorization server sent an approved app request to, as
 * the browser may open it. The server only issues an authorization response
 * to the app's registered redirect_uri, which it accepts only as https or as
 * loopback http (reference-implementation/server/auth.ts,
 * validateAuthorizationCodeRedirectUris). Anything else is refused here, so
 * this can never become an open redirect.
 */
export function appAuthorizationResponse(location: string | null): string {
  let url: URL;
  try {
    url = new URL(location ?? "");
  } catch {
    throw new Error("consent approval redirected without an absolute address");
  }
  const allowedScheme = url.protocol === "https:" || (url.protocol === "http:" && isThisDeviceHost(url.hostname));
  if (!(allowedScheme && url.searchParams.get("code"))) {
    throw new Error("consent approval redirected somewhere other than the app’s authorization response");
  }
  return url.toString();
}

export async function approvePendingApproval(input: {
  kind: "consent" | "owner_device";
  approvalId: string;
  approvalReviewRevision?: string;
  /** True only when the person ticked "This is what I want to share." on the review they pressed Allow on. */
  confirmed?: boolean;
  requestUri?: string;
  userCode?: string | null;
}) {
  if (!input.approvalId) {
    throw new Error(`${input.kind} approval requires approval_id`);
  }

  if (input.kind === "consent") {
    if (!(input.requestUri && input.approvalReviewRevision)) {
      throw new Error("consent approval requires reviewed request_uri and approval_review_revision");
    }
    // An app's request ends in the authorization server's redirect to the
    // app with a one-time code. That redirect belongs to the person's
    // browser: following it here would open the app's callback from this
    // process and leave the browser behind.
    const response = await fetchAs("/consent/approve", {
      body: JSON.stringify({
        approval_review_revision: input.approvalReviewRevision,
        // Only the person's own tick makes this true; the AS refuses an approval without it.
        confirm_reviewed_decision: input.confirmed === true,
        request_uri: input.requestUri,
      }),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
      redirect: "manual",
    });
    if (response.status === 302 || response.status === 303) {
      return { returnTo: appAuthorizationResponse(response.headers.get("location")) };
    }
    const body = await readBody(response);
    if (!response.ok) {
      throw new Error(describeError(body, `consent approval failed (${response.status})`));
    }
    return body;
  }

  // An owner-device request is allowed by the code the person typed from their device, which the server
  // checks against this exact request. Without one there is nothing to send.
  if (!input.userCode?.trim()) {
    throw new Error("Enter the code your device shows to allow this request");
  }
  // JSON, like the consent calls: the server asks a form post for a CSRF token this caller does not hold.
  const response = await fetchAs("/device/approve", {
    body: JSON.stringify({
      approval_id: input.approvalId,
      user_code: input.userCode.trim(),
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  const body = await readBody(response);
  if (!response.ok) {
    throw new Error(describeError(body, `device approval failed (${response.status})`));
  }
  return body;
}

export async function denyPendingApproval(input: {
  kind: "consent" | "owner_device";
  approvalId: string;
  userCode?: string | null;
}) {
  if (!input.approvalId) {
    throw new Error(`${input.kind} denial requires approval_id`);
  }

  if (input.kind === "consent") {
    const response = await fetchAs("/consent/deny", {
      body: JSON.stringify({
        approval_id: input.approvalId,
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
      redirect: "manual",
    });
    if (isRefusalRedirect(response)) {
      return { denied: true };
    }
    const body = await readBody(response);
    if (!response.ok) {
      throw new Error(describeError(body, `consent denial failed (${response.status})`));
    }
    return body;
  }

  const response = await fetchAs("/device/deny", {
    body: JSON.stringify({
      approval_id: input.approvalId,
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  const body = await readBody(response);
  if (!response.ok) {
    throw new Error(describeError(body, `device denial failed (${response.status})`));
  }
  return body;
}
