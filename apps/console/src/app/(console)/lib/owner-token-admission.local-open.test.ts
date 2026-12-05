// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Intentionally open local development: neither the console nor the
 * reference server has `PDPP_OWNER_PASSWORD`, and the reference server runs
 * in its loopback posture, which admits owner routes without a session.
 *
 * The console does not decide this from its own missing password; the split
 * tests show the same console refusing when the AS holds a password. Here the
 * AS admits the request, so the owner bearer is available without a cookie,
 * as it was before.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  OWNER_BEARER_CACHE_ID_HEADER,
  OWNER_SESSION_DEFAULT_SUBJECT_ID,
} from "pdpp-reference-implementation/owner-session-constants";
import { asRequest, installNextRequestMocks, recordFetches, startReference } from "./owner-token-admission.harness.ts";

type OwnerTokenModule = typeof import("./owner-token.ts");
type SettingsActions = typeof import("../settings/desktop-settings-actions.ts");

let reference: Awaited<ReturnType<typeof startReference>>;
let fetches: ReturnType<typeof recordFetches>;
let getOwnerToken: OwnerTokenModule["getOwnerToken"];
let clearOwnerToken: OwnerTokenModule["clearOwnerToken"];
let loadAppConfigAction: SettingsActions["loadAppConfigAction"];
let saveAppConfigAction: SettingsActions["saveAppConfigAction"];

test.before(async () => {
  installNextRequestMocks(test);
  delete process.env.PDPP_OWNER_PASSWORD;
  // Loopback bind, no password: the reference server derives its open
  // local-dev posture itself (a hosted bind without a password refuses to boot).
  reference = await startReference({ ownerAuthSubjectId: OWNER_SESSION_DEFAULT_SUBJECT_ID });
  ({ getOwnerToken } = await import("./owner-token.ts"));
  ({ clearOwnerToken } = await import("./owner-token.ts"));
  ({ loadAppConfigAction, saveAppConfigAction } = await import("../settings/desktop-settings-actions.ts"));
  fetches = recordFetches();
});

test.after(async () => {
  fetches.restore();
  await reference.stop();
});

test("local-open: the AS admits a cookie-less request, so the owner bearer is available", async () => {
  const token = await asRequest(null, () => getOwnerToken());
  assert.ok(token.length > 0);
  const mintUrl = `${reference.asUrl}/oauth/owner_bearer`;
  const mints = fetches.calls.filter(url => url === mintUrl).length;
  assert.equal(await asRequest(null, () => getOwnerToken()), token);
  assert.equal(fetches.calls.filter(url => url === mintUrl).length, mints);
  assert.ok(
    fetches.calls.some((url) => url === `${reference.asUrl}/owner/session`),
    "the console asked the AS instead of assuming it is open"
  );
});

test("local-open: install settings are readable, but the single local owner can also change them", async () => {
  const config = await asRequest(null, () => loadAppConfigAction());
  assert.ok(config);
  assert.equal(
    fetches.calls.some((url) => url.endsWith("/v1/owner/app-config")),
    true,
    "the shared owner token reads the install settings",
  );
  const save = await asRequest(null, () => saveAppConfigAction({ ...config, closeToTray: !config.closeToTray }));
  assert.equal(save.ok, true);
});

test("local-open: separate requests do not join a pending mint without confirmed session identity", async () => {
  const mintUrl = `${reference.asUrl}/oauth/owner_bearer`;
  const check = async (cookie: string | null, caseName: string) => {
    clearOwnerToken();
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((complete) => { resolve = complete; });
      return { promise, resolve };
    };
    const firstMintReached = deferred();
    const secondMintReached = deferred();
    const releaseFirstMint = deferred();
    const originalFetch = globalThis.fetch;
    let mintRequests = 0;
    const requests: Promise<string>[] = [];
    let results: PromiseSettledResult<string>[] = [];
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === mintUrl) {
        mintRequests += 1;
        if (mintRequests === 1) {
          firstMintReached.resolve();
          await releaseFirstMint.promise;
        } else if (mintRequests === 2) {
          secondMintReached.resolve();
        }
      }
      return originalFetch(input, init);
    };
    try {
      requests.push(asRequest(cookie, () => getOwnerToken()));
      await firstMintReached.promise;
      requests.push(asRequest(cookie, () => getOwnerToken()));
      await Promise.race([
        secondMintReached.promise,
        new Promise((done) => setTimeout(done, 1000)),
      ]);
      assert.equal(
        mintRequests,
        2,
        `${caseName} requests must not join a pending mint without AS-confirmed session identity`,
      );
    } finally {
      releaseFirstMint.resolve();
      globalThis.fetch = originalFetch;
      results = await Promise.allSettled(requests);
      clearOwnerToken();
    }
    assert.deepEqual(
      results.map((result) => result.status),
      ["fulfilled", "fulfilled"],
      `both independent ${caseName} mints must complete`,
    );
  };

  await check(null, "cookie-less");
  await check("retained-but-unverified-session-cookie", "retained-cookie");
});

test("local-open: an ambiguous active-person set does not confirm a cached bearer", async () => {
  clearOwnerToken();
  const token = await asRequest(null, () => getOwnerToken());
  const { createPeopleStore } = await import("../../../../../../reference-implementation/server/stores/people-store.ts");
  await createPeopleStore().createPerson({
    isAdmin: false,
    name: "Second local person",
    signInName: "second-local-person",
    subjectId: "owner_open_second",
    verifier: null,
  });

  const candidate = `tok_${createHash("sha256").update(token).digest("base64url")}`;
  const response = await fetch(`${reference.asUrl}/owner/session`, {
    headers: { [OWNER_BEARER_CACHE_ID_HEADER]: candidate },
  });
  assert.equal(response.status, 204);
  assert.equal(
    response.headers.get(OWNER_BEARER_CACHE_ID_HEADER),
    null,
    "open local mode must not confirm a bearer when more than one active person exists",
  );
});
