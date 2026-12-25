// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";

const asUrl = "http://as.test";

mock.module(new URL("../(console)/lib/owner-token.ts", import.meta.url).href, {
  namedExports: {
    referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
    getAsInternalUrl: () => asUrl,
    getOwnerSessionCookieHeader: async () => "test-owner",
    withOwnerSessionCookie: async (init: RequestInit) => init,
  },
});
mock.module(new URL("../(console)/lib/verify-session.ts", import.meta.url).href, {
  namedExports: { verifyDashboardSession: async () => {} },
});

mock.module(new URL("../(console)/apps/load-grant-connector-manifests.ts", import.meta.url).href, {
  namedExports: { loadGrantConnectorManifests: async () => ({ manifests: [] }) },
});

const loadActions = () => import("./actions.ts");

function apiResponse(body: unknown, status = 400): Response {
  return new Response(JSON.stringify(body), { status });
}

test("the server's own owner-facing sentence is shown, not replaced by the code's copy", async () => {
  // Brief consent-repair 2: the server sends its reason to the owner as an
  // invalid_request sentence (hosted-mcp-grant-expiry.ts, as-authorize.ts
  // renderHostedMcpPickerValidationPage); that reason must reach the screen.
  const { rejectConsentChallenge } = await loadActions();
  const fetchMock = mock.method(globalThis, "fetch", async () =>
    apiResponse({ error: "invalid_request", error_description: "Choose an end date in the future." })
  );
  try {
    assert.deepEqual(await rejectConsentChallenge("challenge"), {
      ok: false,
      message: "Choose an end date in the future.",
    });
  } finally {
    fetchMock.mock.restore();
  }
});

test("a known OAuth code with a terse server description returns plain owner-facing copy", async () => {
  const { rejectConsentChallenge } = await loadActions();
  const fetchMock = mock.method(globalThis, "fetch", async () =>
    apiResponse({ error: "not_found", error_description: "Unknown or expired consent challenge" }, 404)
  );
  try {
    assert.deepEqual(await rejectConsentChallenge("challenge"), {
      ok: false,
      message: "This request expired or was already answered. Apps shows what can read your data.",
      terminal: true,
    });
  } finally {
    fetchMock.mock.restore();
  }
});

test("an unknown code uses the server description, never a stack", async () => {
  const { rejectConsentChallenge } = await loadActions();
  const fetchMock = mock.method(globalThis, "fetch", async () =>
    apiResponse({ error: "stale_review", error_description: "Your data sources changed. Review them and try again." })
  );
  try {
    assert.deepEqual(await rejectConsentChallenge("challenge"), {
      ok: false,
      message: "Your data sources changed. Review them and try again.",
    });
  } finally {
    fetchMock.mock.restore();
  }
});

test("an error description containing a stack is replaced with safe copy", async () => {
  const { rejectConsentChallenge } = await loadActions();
  const fetchMock = mock.method(globalThis, "fetch", async () =>
    apiResponse({ error: "internal_error", error_description: "Error: private\n    at secret (/srv/app.js:1:2)" })
  );
  try {
    const result = await rejectConsentChallenge("challenge");
    assert.deepEqual(result, {
      ok: false,
      message: "This request could not be completed. Nothing was shared.",
    });
    assert.doesNotMatch(JSON.stringify(result), /private|secret|srv\/app/);
  } finally {
    fetchMock.mock.restore();
  }
});

test("malformed error fields cannot bypass the fallback", async () => {
  const { rejectConsentChallenge } = await loadActions();
  const fetchMock = mock.method(globalThis, "fetch", async () =>
    apiResponse({ error: "constructor", error_description: 27 })
  );
  try {
    assert.deepEqual(await rejectConsentChallenge("challenge"), {
      ok: false,
      message: "This request could not be completed. Nothing was shared.",
    });
  } finally {
    fetchMock.mock.restore();
  }
});

test("a successful rejection returns the redirect in the result contract", async () => {
  const { rejectConsentChallenge } = await loadActions();
  const fetchMock = mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ redirect_url: "https://app.example/return" }), { status: 200 })
  );
  try {
    assert.deepEqual(await rejectConsentChallenge("challenge"), {
      ok: true,
      redirectUrl: "https://app.example/return",
    });
  } finally {
    fetchMock.mock.restore();
  }
});

for (const [label, description] of [
  ["a raw exception message", "Cannot read properties of undefined (reading 'streams')"],
  ["a database error with an internal code", 'duplicate key value violates unique constraint "grants_pkey"'],
  ["a sentence carrying a URL with a secret", "Return to https://app.example/cb?code=abc123&state=s3cret to finish."],
  ["a sentence naming an internal code", "The request failed with consent_challenge_mismatch."],
]) {
  test(`${label} never reaches the screen`, async () => {
    const { rejectConsentChallenge } = await loadActions();
    const fetchMock = mock.method(globalThis, "fetch", async () =>
      apiResponse({ error: "invalid_request", error_description: description })
    );
    try {
      assert.deepEqual(await rejectConsentChallenge("challenge"), {
        ok: false,
        message: "This request is no longer valid. Nothing was shared.",
      });
    } finally {
      fetchMock.mock.restore();
    }
  });
}

const decision = {
  accessMode: "continuous",
  confirmed: false,
  grantExpiry: "90d",
  reviewDigest: "review-digest",
  sources: [{ sourceId: "spotify:account-1", streamIds: ["spotify:account-1:top_artists"], streamNames: ["top_artists"] }],
  streamFields: {},
  streamRanges: {},
};

for (const retryable of [true, false]) {
  test(`a failed approval with retryable=${retryable} returns the corresponding safe recovery`, async () => {
    const { acceptConsentChallenge } = await loadActions();
    const fetchMock = mock.method(globalThis, "fetch", async () =>
      apiResponse({ error: "server_error", error_description: "Internal issuance diagnostic.", retryable }, 500)
    );
    try {
      assert.deepEqual(await acceptConsentChallenge("challenge", "client", { ...decision, confirmed: true }), retryable
        ? { ok: false, message: "This request could not be completed. Try again.", retryable: true }
        : { ok: false, message: "This request could not be completed.", terminal: true });
    } finally {
      fetchMock.mock.restore();
    }
  });
}

// The AS refuses an accept the person did not confirm. The console says so on the wire too: only a decision that says
// confirmed makes the field true, so one without it, or with false, sends `false` and the server's answer reaches the screen.
test("an accept that carries no confirmation sends a false one and shows the server's refusal", async () => {
  const { acceptConsentChallenge } = await loadActions();
  const { approvalNeedsConfirmation } = await import("@pdpp/display");
  for (const unticked of [decision, { ...decision, confirmed: undefined as unknown as boolean }]) {
    const sent: Array<Record<string, unknown>> = [];
    const fetchMock = mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push(body);
      return body.confirm_reviewed_decision === true
        ? new Response(JSON.stringify({ redirect_url: "https://app.example/return" }), { status: 200 })
        : apiResponse({ error: "invalid_request", error_description: approvalNeedsConfirmation });
    });
    try {
      assert.deepEqual(await acceptConsentChallenge("challenge", "client", unticked), { ok: false, message: approvalNeedsConfirmation });
      assert.equal(sent.length, 1);
      assert.equal(sent[0]?.confirm_reviewed_decision, false, "no tick is a false on the wire, never a missing or true field");
      assert.deepEqual(await acceptConsentChallenge("challenge", "client", { ...decision, confirmed: true }), {
        ok: true,
        redirectUrl: "https://app.example/return",
      });
      assert.equal(sent[1]?.confirm_reviewed_decision, true, "only the ticked decision sends true");
    } finally {
      fetchMock.mock.restore();
    }
  }
});


test("the plain approval form preserves the server's recovery decision", async () => {
  const { acceptConsentForm } = await import("./form-actions.ts");
  const { pickProblemMessage } = await import("../../components/consent-screen/consent-form-decision.ts");
  const model = {
    client: { id: "client" },
    grantExpiry: { options: [{ id: "90d" }] },
    reviewDigest: "review-digest",
    sources: [{ id: "spotify:account", streams: [{ id: "spotify:account:saved_tracks", name: "saved_tracks", fields: [] }] }],
  };
  const form = new FormData();
  form.set("stream", "spotify:account:saved_tracks");
  form.set("confirm_reviewed_decision", "1");
  form.set("duration", "90d");
  form.set("review_digest", model.reviewDigest);

  for (const retryable of [true, false]) {
    let posts = 0;
    const fetchMock = mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== "POST") return apiResponse(model, 200);
      posts += 1;
      return apiResponse({ error: "server_error", retryable }, 500);
    });
    try {
      await assert.rejects(acceptConsentForm("challenge", form), (error: unknown) => {
        assert.ok(error instanceof Error && error.message === "NEXT_REDIRECT" && "digest" in error);
        const url = new URL(String(error.digest).split(";")[2] ?? "", asUrl);
        assert.equal(url.pathname, "/consent");
        assert.equal(url.searchParams.get("challenge"), "challenge");
        const problem = url.searchParams.get("problem");
        assert.equal(problem, retryable ? "retry" : "interrupted");
        if (retryable) assert.equal(pickProblemMessage(problem ?? undefined), "This request could not be completed. Try again.");
        return true;
      });
      assert.equal(posts, 1, "the plain form attempted the approval");
    } finally {
      fetchMock.mock.restore();
    }
  }
});
