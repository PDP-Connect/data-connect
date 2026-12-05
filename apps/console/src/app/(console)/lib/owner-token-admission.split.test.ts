// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Split deployment: only the authorization server holds
 * `PDPP_OWNER_PASSWORD`; the console process does not.
 *
 * In this topology the console must still ask the AS to judge the forwarded
 * cookie because it does not hold the password. The owner bearer that
 * `getOwnerToken()` returns goes straight to the RS, which checks only the
 * bearer. So `getOwnerToken()` must establish that the CURRENT request is the
 * owner's before it mints a bearer, and must hold no bearer, cached or in
 * flight, that outlives its request: a bearer held between requests is not
 * evidence about the next request's person. One request that fans out to many
 * reads mints once; the next request mints again.
 *
 * Real console modules, real reference AS/RS; see the harness for what is
 * substituted.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { OWNER_AUTH_COOKIE_NAME } from "pdpp-reference-implementation/owner-session-constants";
import {
  asRequest,
  installNextRequestMocks,
  isLoginRedirect,
  issueSessionCookie,
  OWNER_PASSWORD,
  recordFetches,
  startReference,
} from "./owner-token-admission.harness.ts";

type OwnerTokenModule = typeof import("./owner-token.ts");
type SettingsActions = typeof import("../settings/desktop-settings-actions.ts");
type VerifyModule = typeof import("./verify-session.ts");

let reference: Awaited<ReturnType<typeof startReference>>;
let fetches: ReturnType<typeof recordFetches>;
let ownerCookie: string;
let getOwnerToken: OwnerTokenModule["getOwnerToken"];
let isOwnerSessionGateEnabled: OwnerTokenModule["isOwnerSessionGateEnabled"];
let loadAppConfigAction: SettingsActions["loadAppConfigAction"];
let saveAppConfigAction: SettingsActions["saveAppConfigAction"];
let verifyDashboardSession: VerifyModule["verifyDashboardSession"];

test.before(async () => {
  installNextRequestMocks(test, { renderCache: true });
  delete process.env.PDPP_OWNER_PASSWORD;
  reference = await startReference({ ownerAuthPassword: OWNER_PASSWORD });
  ({ getOwnerToken, isOwnerSessionGateEnabled } = await import("./owner-token.ts"));
  ({ verifyDashboardSession } = await import("./verify-session.ts"));
  ({ loadAppConfigAction, saveAppConfigAction } = await import("../settings/desktop-settings-actions.ts"));
  ownerCookie = await issueSessionCookie(reference.asUrl, OWNER_PASSWORD);
  fetches = recordFetches();
});

test.after(async () => {
  fetches.restore();
  await reference.stop();
});

function asCalls(): string[] {
  return fetches.calls.filter((url) => url.startsWith(reference.asUrl));
}

function mintCalls(): string[] {
  return asCalls().filter((url) => url.includes("/oauth/") || url.includes("/device/"));
}

function sessionChecks(): number {
  return asCalls().filter((url) => url.endsWith("/owner/session")).length;
}

const FAN_OUT = 8;

/** One server request whose render reads the bearer `FAN_OUT` times at once, as a page with many RS reads does. */
function fanOut(cookie: string | null): Promise<string[]> {
  return asRequest(cookie, () => Promise.all(Array.from({ length: FAN_OUT }, () => getOwnerToken())));
}

test("split topology: the console holds no password, so its local gate is off", () => {
  assert.equal(isOwnerSessionGateEnabled(), false);
});

test("split: the DAL checks the AS even when the console has no password", async () => {
  await assert.rejects(asRequest(null, () => verifyDashboardSession()), isLoginRedirect);
  assert.ok(asCalls().some((url) => url === `${reference.asUrl}/owner/session`));
  await asRequest(ownerCookie, () => verifyDashboardSession());
});

test("split: AS session-check failures do not redirect to sign-in or start a mint", async () => {
  const originalFetch = globalThis.fetch;
  const mintsBefore = mintCalls().length;
  try {
    for (const status of [503, 404]) {
      globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return url === `${reference.asUrl}/owner/session`
          ? Promise.resolve(new Response("AS unavailable", { status }))
          : originalFetch(input, init);
      };
      await assert.rejects(
        asRequest(ownerCookie, () => verifyDashboardSession()),
        new RegExp(`owner session check failed \\(${status}\\)`)
      );
      await assert.rejects(
        asRequest(ownerCookie, () => getOwnerToken()),
        new RegExp(`owner session check failed \\(${status}\\)`)
      );
    }
    assert.equal(mintCalls().length, mintsBefore, "a failed AS check must not start a bearer mint");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("split: authenticated request, then anonymous request — nothing carries over", async () => {
  const token = await asRequest(ownerCookie, () => getOwnerToken());
  assert.ok(token.length > 0);

  const mintsBefore = mintCalls().length;
  await assert.rejects(asRequest(null, () => getOwnerToken()), isLoginRedirect);
  assert.equal(mintCalls().length, mintsBefore, "the anonymous request must not start a mint either");

  // The owner's next request signs in fresh: one more mint, nothing served from the earlier request.
  assert.equal(await asRequest(ownerCookie, () => getOwnerToken()), token);
  assert.equal(mintCalls().length, mintsBefore + 1);
});

test("split: force=true does not skip admission", async () => {
  await asRequest(ownerCookie, () => getOwnerToken());
  const mintsBefore = mintCalls().length;
  await assert.rejects(asRequest(null, () => getOwnerToken(true)), isLoginRedirect);
  assert.equal(mintCalls().length, mintsBefore);
});

test("split: a rejected admission never mints, however many reads the request fans out to", async () => {
  const unknown = "unknown-session-id";
  const mintsBefore = mintCalls().length;
  const checksBefore = sessionChecks();
  for (const cookie of [null, unknown]) {
    const settled = await Promise.allSettled(
      Array.from({ length: FAN_OUT }, () => asRequest(cookie, () => getOwnerToken()))
    );
    for (const result of settled) {
      assert.equal(result.status, "rejected");
      assert.ok(isLoginRedirect((result as PromiseRejectedResult).reason));
    }
  }
  assert.equal(mintCalls().length, mintsBefore, "no rejected request starts a mint");
  assert.equal(sessionChecks(), checksBefore + 2 * FAN_OUT, "each request is judged by the AS itself");

  // One rejected request fanning out to many reads asks the AS once and redirects every read.
  const sameRequest = await asRequest(unknown, () =>
    Promise.allSettled(Array.from({ length: FAN_OUT }, () => getOwnerToken()))
  );
  assert.ok(sameRequest.every((result) => result.status === "rejected" && isLoginRedirect(result.reason)));
  assert.equal(sessionChecks(), checksBefore + 2 * FAN_OUT + 1);
  assert.equal(mintCalls().length, mintsBefore);
});

test("split: one request that fans out to many reads mints once; the next request mints again", async () => {
  const mints = mintCalls().length;
  const checks = sessionChecks();
  const first = await fanOut(ownerCookie);
  assert.equal(new Set(first).size, 1, "every read in the request carries the same bearer");
  assert.equal(mintCalls().length, mints + 1, "one mint for the whole render");
  assert.equal(sessionChecks(), checks + 1, "one admission for the whole render");

  const second = await fanOut(ownerCookie);
  assert.equal(second.length, FAN_OUT);
  assert.equal(mintCalls().length, mints + 2, "the next request mints for itself");
  assert.equal(sessionChecks(), checks + 2);
});

test("split: two people's requests, overlapping or alternating, never share a bearer", async () => {
  const otherCookie = await issueSessionCookie(reference.asUrl, OWNER_PASSWORD);
  const mints = mintCalls().length;

  const [mine, theirs] = await Promise.all([fanOut(ownerCookie), fanOut(otherCookie)]);
  assert.equal(new Set(mine).size, 1);
  assert.equal(new Set(theirs).size, 1);
  assert.notEqual(mine[0], theirs[0], "each session gets the bearer the AS issued for it");
  assert.equal(mintCalls().length, mints + 2, "one mint per request, none joined across people");

  for (const [cookie, bearer] of [[ownerCookie, mine[0]], [otherCookie, theirs[0]], [ownerCookie, mine[0]]] as const) {
    assert.equal(await asRequest(cookie, () => getOwnerToken()), bearer, "a later request gets its own person's bearer");
  }
  assert.equal(mintCalls().length, mints + 5, "alternating requests each mint; nothing is served from a held bearer");
});

test("split: anonymous request, then authenticated request — the owner is not blocked", async () => {
  await assert.rejects(asRequest(null, () => getOwnerToken()), isLoginRedirect);
  const token = await asRequest(ownerCookie, () => getOwnerToken());
  assert.ok(token.length > 0);
});

test("split: an anonymous request cannot join an authenticated mint that is in flight", async () => {
  const ownerBearerCalls = () => asCalls().filter((url) => url.endsWith("/oauth/owner_bearer")).length;
  const before = ownerBearerCalls();

  const owner = asRequest(ownerCookie, () => getOwnerToken());
  // Wait until the owner's mint is really on the wire before the anonymous
  // request arrives, so it would find the shared in-flight promise.
  while (ownerBearerCalls() === before) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const anonymous = asRequest(null, () => getOwnerToken());

  const [ownerResult, anonymousResult] = await Promise.allSettled([owner, anonymous]);
  assert.equal(ownerResult.status, "fulfilled");
  assert.equal(anonymousResult.status, "rejected");
  assert.ok(isLoginRedirect((anonymousResult as PromiseRejectedResult).reason));
});

test("split: concurrent anonymous and authenticated requests", async () => {
  const [anonymousResult, ownerResult] = await Promise.allSettled([
    asRequest(null, () => getOwnerToken()),
    asRequest(ownerCookie, () => getOwnerToken()),
  ]);
  assert.equal(anonymousResult.status, "rejected");
  assert.ok(isLoginRedirect((anonymousResult as PromiseRejectedResult).reason));
  assert.equal(ownerResult.status, "fulfilled");
});

test("split: an unknown session cookie is refused after the owner has been served", async () => {
  await asRequest(ownerCookie, () => getOwnerToken());
  await assert.rejects(asRequest("unknown-session-id", () => getOwnerToken()), isLoginRedirect);
});

test("split: after logout the browser has no session, and an earlier request does not stand in for one", async () => {
  await asRequest(ownerCookie, () => getOwnerToken());
  const logoutCookie = await issueSessionCookie(reference.asUrl, OWNER_PASSWORD);
  const logout = await fetch(`${reference.asUrl}/owner/logout`, {
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Cookie: `pdpp_owner_session=${logoutCookie}`,
    },
    method: "POST",
  });
  assert.equal(logout.status, 204);
  assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/);
  await assert.rejects(asRequest(null, () => getOwnerToken()), isLoginRedirect);
});

test("split: a session revoked by logout is refused", async () => {
  await asRequest(ownerCookie, () => getOwnerToken());
  const revocableCookie = await issueSessionCookie(reference.asUrl, OWNER_PASSWORD);
  const logout = await fetch(`${reference.asUrl}/owner/logout`, {
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Cookie: `pdpp_owner_session=${revocableCookie}`,
    },
    method: "POST",
  });
  assert.equal(logout.status, 204);
  await assert.rejects(asRequest(revocableCookie, () => getOwnerToken()), isLoginRedirect);
});

test("split: owner read and mutation through the Server Actions reach the real RS only for the owner", async () => {
  const initial = await asRequest(ownerCookie, () => loadAppConfigAction());
  assert.equal(typeof initial.startMinimized, "boolean");

  const saved = await asRequest(ownerCookie, () =>
    saveAppConfigAction({ ...initial, startMinimized: !initial.startMinimized })
  );
  assert.ok(saved.ok, saved.ok ? "" : saved.message);
  assert.equal(saved.config.startMinimized, !initial.startMinimized);

  // Anonymous read: redirected to login, no config returned.
  await assert.rejects(asRequest(null, () => loadAppConfigAction()), isLoginRedirect);

  // Anonymous mutation: refused, and the stored config is unchanged.
  const rsWritesBefore = fetches.calls.filter((url) => url.startsWith(reference.rsUrl)).length;
  await assert.rejects(
    asRequest(null, () => saveAppConfigAction({ ...initial, closeToTray: !initial.closeToTray })),
    isLoginRedirect
  );
  assert.equal(
    fetches.calls.filter((url) => url.startsWith(reference.rsUrl)).length,
    rsWritesBefore,
    "the anonymous request must never reach the RS"
  );
  const after = await asRequest(ownerCookie, () => loadAppConfigAction());
  assert.equal(after.closeToTray, initial.closeToTray);
  assert.equal(after.startMinimized, !initial.startMinimized);
});

test("split: a 2xx answer without a usable access_token fails the mint and is not reused", async () => {
  const original = globalThis.fetch;
  let mintCalls = 0;
  const isMint = (input: Parameters<typeof fetch>[0]) =>
    String(input instanceof Request ? input.url : input).endsWith("/oauth/owner_bearer");
  for (const answer of [{}, { access_token: "" }, { access_token: "   " }, { access_token: "two words" }, { access_token: 5 }]) {
    globalThis.fetch = (input, init) => {
      if (!isMint(input)) return original(input, init);
      mintCalls += 1;
      return Promise.resolve(Response.json(answer));
    };
    try {
      await assert.rejects(
        asRequest(ownerCookie, () => getOwnerToken()),
        /owner_bearer answered without an access_token/
      );
    } finally {
      globalThis.fetch = original;
    }
  }
  assert.equal(mintCalls, 5, "every bad answer was a fresh mint call, none replayed");
  globalThis.fetch = (input, init) => {
    if (isMint(input)) mintCalls += 1;
    return original(input, init);
  };
  try {
    assert.ok((await asRequest(ownerCookie, () => getOwnerToken())).length > 0, "the next request mints normally");
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(mintCalls, 6, "the next attempt after the bad answers made a fresh mint call");
});

test("split: revoking a console credential leaves the browser session usable", async () => {
  const original = await asRequest(ownerCookie, () => getOwnerToken());
  const otherCookie = await issueSessionCookie(reference.asUrl, OWNER_PASSWORD);
  const other = await asRequest(otherCookie, () => getOwnerToken());
  assert.notEqual(original, other);
  const publicId = `tok_${createHash("sha256").update(original).digest("base64url")}`;
  const revoke = await fetch(`${reference.asUrl}/owner/bearers/${publicId}/revoke`, {
    headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: `${OWNER_AUTH_COOKIE_NAME}=${ownerCookie}` },
    method: "POST",
  });
  assert.equal(revoke.status, 204);
  const mintCount = mintCalls().length;
  const fresh = await asRequest(ownerCookie, () => getOwnerToken());
  assert.notEqual(fresh, original);
  assert.equal(await asRequest(otherCookie, () => getOwnerToken()), other);
  assert.equal(mintCalls().length, mintCount + 2, "each request mints; the revoked credential is not served again");
});


for (const failRefresh of [false, true]) {
  test(`split: a ${failRefresh ? "failed" : "successful"} forced refresh is followed by the replacement bearer`, async () => {
    const cookie = await issueSessionCookie(reference.asUrl, OWNER_PASSWORD);
    const original = await asRequest(cookie, () => getOwnerToken());
    const otherCookie = await issueSessionCookie(reference.asUrl, OWNER_PASSWORD);
    const otherBearer = await asRequest(otherCookie, () => getOwnerToken());
    const admissionsBefore = asCalls().filter((url) => url.endsWith("/owner/session")).length;
    await asRequest(cookie, async () => {
      assert.ok((await getOwnerToken()) === original, "the render starts with the bearer its session minted");
      const publicId = `tok_${createHash("sha256").update(original).digest("base64url")}`;
      const revoked = await fetch(`${reference.asUrl}/owner/bearers/${publicId}/revoke`, {
        headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: `${OWNER_AUTH_COOKIE_NAME}=${cookie}` },
        method: "POST",
      });
      assert.equal(revoked.status, 204);

      let refreshed: string | undefined;
      if (failRefresh) {
        const originalFetch = globalThis.fetch;
        try {
          globalThis.fetch = (input, init) => String(input) === `${reference.asUrl}/oauth/owner_bearer`
            ? Promise.resolve(new Response("Temporarily unavailable", { status: 503 }))
            : originalFetch(input, init);
          await assert.rejects(getOwnerToken(true), /owner_bearer failed \(503\)/);
        } finally {
          globalThis.fetch = originalFetch;
        }
      } else {
        refreshed = await getOwnerToken(true);
      }

      const next = await getOwnerToken();
      assert.ok(next !== original, "the render no longer uses the revoked bearer");
      if (refreshed) assert.ok(next === refreshed, "the render uses its replacement bearer");
      assert.equal(asCalls().filter((url) => url.endsWith("/owner/session")).length, admissionsBefore + 1);
      assert.ok((await asRequest(otherCookie, () => getOwnerToken())) === otherBearer);
    });
  });
}
