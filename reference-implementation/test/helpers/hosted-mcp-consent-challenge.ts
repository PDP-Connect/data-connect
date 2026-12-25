// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "./configured-console-origin.ts";
import assert from "node:assert/strict";

/**
 * Start the real authorization transaction before submitting a legacy form.
 * The form then carries the challenge and the digest of the review it offers,
 * as the page does, unless the test already set a digest of its own.
 */
export async function bindHostedMcpConsentChallenge(asUrl: string, params: URLSearchParams): Promise<void> {
  const authorizeUrl = new URL("/oauth/authorize", asUrl);
  for (const key of ["client_id", "redirect_uri", "response_type", "state", "code_challenge", "code_challenge_method"]) {
    const value = params.get(key);
    if (value !== null) {
      authorizeUrl.searchParams.set(key, value);
    }
  }
  const response = await fetch(authorizeUrl, { redirect: "manual" });
  assert.equal(response.status, 302, "authorization must hand off to a consent challenge");
  const location = response.headers.get("location");
  assert.ok(location, "authorization must provide a consent redirect");
  const challenge = new URL(location, asUrl).searchParams.get("challenge");
  assert.ok(challenge, "authorization must create a consent challenge");
  params.set("consent_challenge", challenge);
  if (!params.has("review_digest")) {
    const review = await fetch(new URL(`/oauth/authorize/consent-challenges/${challenge}`, asUrl));
    assert.equal(review.status, 200, "the challenge must offer a review");
    params.set("review_digest", ((await review.json()) as { reviewDigest: string }).reviewDigest);
  }
}
