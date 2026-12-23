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
    if ((await reviewResponse.text()).includes('"account_choice_required"')) {
      throw new Error("Choose which account to share on the approval page, then try again.");
    }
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

export async function approveConsentRequest(requestUri: string, confirmed: boolean, expectedRevision: string) {
  const review = await fetchConsentReview(requestUri);
  // The tick approves exactly the version that was shown. If the request was
  // re-staged since the page rendered, refuse and let the caller re-render
  // instead of granting the newer, unseen version.
  if (!expectedRevision || review.revision !== expectedRevision) {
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
