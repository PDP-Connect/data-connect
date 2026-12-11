// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The first-invite check when the server answers that it could not finish in
 * time (HTTP 503 with Retry-After and its own "try again" words, from
 * test/people-fence-busy-routes.test.ts in the reference implementation). The
 * real action turns that answer into the before-invite page's message. A person
 * action gets its own words the same way.
 */

import assert from "node:assert/strict";
import { mock, test } from "node:test";

const BUSY_BODY = {
  error: { code: "people_busy", message: "Couldn't turn on invitations. Try again." },
};
const requested: { path: string; body: unknown }[] = [];
let answer: () => Response = () => new Response(null, { status: 500 });

mock.module("next/navigation", {
  exports: {
    usePathname: () => "/settings/people",
    useRouter: () => ({ prefetch: () => undefined, push: () => undefined, refresh: () => undefined }),
    useSearchParams: () => new URLSearchParams(),
  },
});
mock.module("next/cache", { exports: { revalidatePath: () => undefined } });
mock.module("../../lib/dashboard-access.ts", { exports: { requireDashboardAccess: async () => undefined } });
mock.module("../../lib/login-redirect.ts", { exports: { redirectToOwnerLogin: async () => undefined } });
mock.module("../../lib/owner-token.ts", { exports: { toReferencePublicUrl: (value: string) => value } });
mock.module("./people-data.ts", {
  exports: {
    referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
    peopleInviteTarget: async () => ({ kind: "unavailable" }),
    requestPeople: async (path: string, body?: object) => {
      requested.push({ path, body });
      return answer();
    },
  },
});

function busy(): Response {
  return new Response(JSON.stringify(BUSY_BODY), {
    headers: { "Content-Type": "application/json", "Retry-After": "2" },
    status: 503,
  });
}

test("a person action gets its own try-again words from a busy answer", async () => {
  const { changePerson } = await import("./people-actions.ts");
  answer = () =>
    new Response(
      JSON.stringify({ error: { code: "people_busy", message: "Could not update this person. Try again." } }),
      { headers: { "Content-Type": "application/json", "Retry-After": "2" }, status: 503 },
    );
  assert.deepEqual(await changePerson("person_1", "pause"), {
    ok: false,
    message: "Could not update this person. Try again.",
  });
});

test("a busy answer to the first-invite check comes back as its own words", async () => {
  // The before-invite page shows these words and keeps the typed names (before-invite-check.behavior.test.tsx,
  // "a check the server could not finish says so and keeps the names typed, ready to send again").
  const { checkFirstInvite } = await import("./people-actions.ts");
  answer = busy;
  requested.length = 0;
  assert.deepEqual(await checkFirstInvite("ada", "Ada Lovelace"), { ok: false, message: "Couldn't turn on invitations. Try again." });
  assert.deepEqual(requested.at(-1), { path: "/owner/people/first-invite", body: { name: "Ada Lovelace", signInName: "ada" } });
});
