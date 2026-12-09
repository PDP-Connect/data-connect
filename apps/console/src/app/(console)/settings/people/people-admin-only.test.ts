// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: a signed-in member reaches the admin's People screens or actions.
 * Oracle: the server answers a member's session 404 on every People route (reference-implementation
 * people-access-manifest replays that); the console must then show "not found" for a page and a
 * refusal for an action, never the admin's roster, check or an invitation link.
 */
import assert from "node:assert/strict";
import { mock, test } from "node:test";

class NotFound extends Error {}
class Redirected extends Error {}

const answers = new Map<string, { status: number; body?: unknown }>();
const asked: string[] = [];

mock.module("server-only", { exports: {} });
mock.module("next/navigation", {
  exports: {
    notFound: () => {
      throw new NotFound();
    },
  },
});
mock.module("next/cache", { exports: { revalidatePath: () => undefined } });
mock.module("../../lib/dashboard-access.ts", { exports: { requireDashboardAccess: async () => undefined } });
mock.module("../../lib/login-redirect.ts", {
  exports: {
    redirectToOwnerLogin: async () => {
      throw new Redirected();
    },
  },
});
mock.module("../../lib/owner-token.ts", {
  exports: {
    getAsInternalUrl: () => "http://as.test",
    getReferencePublicOrigin: async () => "https://home.example",
    // people-data.ts sends every request through referenceFetch; here it is the test's own fetch below.
    referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
    toReferencePublicUrl: async (link: string) => link,
    withOwnerSessionCookie: async (init: RequestInit) => init,
  },
});
mock.module("../settings-host.ts", { exports: { isManagedDesktopHost: () => false } });

function answerEvery(status: number, body?: unknown) {
  answers.clear();
  answers.set("*", { status, body });
}

globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input);
  asked.push(url);
  const answer = answers.get("*") ?? { status: 500 };
  return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status });
}) as typeof fetch;

test("a member's 404 shows 'not found' for the People page and the check page", async () => {
  const { loadFirstInvite, loadPeople } = await import("./people-data.ts");
  answerEvery(404, { error: { code: "not_found" } });
  await assert.rejects(loadPeople(), NotFound);
  await assert.rejects(loadFirstInvite("/settings/people/before-invite"), NotFound);
});

test("a member never receives the roster's space figures", async () => {
  const { loadPeople } = await import("./people-data.ts");
  // Even if a body with figures came back with the refusal, the page must not carry it on.
  answerEvery(404, { people: [{ name: "Sam", storageBytes: 6_400_000_000 }], error: { code: "not_found" } });
  await assert.rejects(loadPeople(), NotFound);
  assert.ok(asked.every((url) => !url.includes("storage")));
});

test("a signed-out request is sent to sign in, and a server error shows no stale answer", async () => {
  const { loadFirstInvite } = await import("./people-data.ts");
  answerEvery(401);
  await assert.rejects(loadFirstInvite("/settings/people/before-invite"), Redirected);
  answerEvery(503);
  assert.equal(await loadFirstInvite("/settings/people/before-invite"), null);
});

test("the admin's check page reads the first-invite state", async () => {
  const { loadFirstInvite } = await import("./people-data.ts");
  answerEvery(200, { invitingAllowed: true, hasOutsideAddress: false, signInName: "sam", object: "first_invite_check" });
  assert.deepEqual(await loadFirstInvite("/settings/people/before-invite"), {
    displayName: null,
    invitingAllowed: true,
    hasOutsideAddress: false,
    signInName: "sam",
  });
});

test("every People action reports a member's 404 as a refusal and returns no link or count", async () => {
  const { cancelInvite, changePerson, checkFirstInvite, claimUnassigned, createInvite } = await import(
    "./people-actions.ts"
  );
  answerEvery(404, { error: { code: "not_found" } });
  const refusal = { ok: false, message: "That item is no longer available." };
  assert.deepEqual(await checkFirstInvite("sam", "Sam Rivera"), refusal);
  assert.deepEqual(await claimUnassigned({ displayName: "Sam Rivera", signInName: "sam" }), refusal);
  assert.deepEqual(await createInvite("Alex Rivera", "attempt-0123456789abcdef"), refusal);
  assert.deepEqual(await cancelInvite(`inv_${"a".repeat(22)}`), refusal);
  assert.deepEqual(await changePerson("person_1", "pause"), refusal);
});

test("a passed check hands the page the admin's counts", async () => {
  const { checkFirstInvite } = await import("./people-actions.ts");
  answerEvery(200, {
    displayName: "Sam Rivera",
    invitingAllowed: true,
    object: "first_invite_check",
    ownership: { counts: { sources: 2, apps: 1, tokens: 3 }, passed: true, summary: "Everything here is yours: 2 sources.", unowned: {} },
    signInName: "sam",
  });
  const result = await checkFirstInvite("sam", "Sam Rivera");
  assert.ok(result.ok);
  assert.deepEqual(result.ownership?.counts, { sources: 2, apps: 1, tokens: 3 });
});
