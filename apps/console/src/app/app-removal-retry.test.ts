// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";

const AS_URL = "http://as.internal";

class Redirect extends Error {
  readonly target: string;
  constructor(target: string) {
    super(`redirect ${target}`);
    this.target = target;
  }
}

// Mutable fake world: which packages/grants still exist, and whether the
// per-grant revoke endpoint currently fails.
const livePackages = new Set<string>();
const liveGrants = new Set<string>();
const revokedPackages: string[] = [];
const revokedGrants: string[] = [];
let grantRevokeFails = false;

mock.module("next/cache", { namedExports: { revalidatePath: () => {} } });
mock.module("next/navigation", {
  namedExports: {
    redirect: (target: string) => {
      throw new Redirect(target);
    },
  },
});
mock.module("./(console)/lib/dashboard-access.ts", {
  namedExports: { requireDashboardAccess: async () => {} },
});
mock.module("./(console)/lib/owner-token.ts", {
  namedExports: {
    referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
    getAsInternalUrl: () => AS_URL,
    getOwnerToken: async () => "owner-token",
  },
});
mock.module("./(console)/lib/ref-client.ts", {
  namedExports: {
    getGrantTimeline: async (id: string) => ({ id }),
    listAppAccess: async () => ({
      data: [{ sources: [{ grant_ids: [...liveGrants] }] }],
    }),
    getGrantPackage: async (id: string) => (livePackages.has(id) ? { grant_package_id: id } : null),
    revokeGrantPackage: async (packageId: string) => {
      revokedPackages.push(packageId);
      livePackages.delete(packageId);
    },
  },
});

globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input);
  const grantId = decodeURIComponent(url.slice(`${AS_URL}/grants/`.length, -"/revoke".length));
  if (grantRevokeFails) return new Response("{}", { status: 500 });
  revokedGrants.push(grantId);
  liveGrants.delete(grantId);
  return new Response("{}", { status: 200 });
}) as typeof fetch;

function form(entries: readonly (readonly [string, string])[]): FormData {
  const data = new FormData();
  for (const [name, value] of entries) data.append(name, value);
  return data;
}

async function run(
  entries: readonly (readonly [string, string])[]
): Promise<{ message: string } | { redirect: string }> {
  const { revokeGrantAccessAction } = await import("./(console)/apps/[grantId]/revoke-action.ts");
  try {
    const result = await revokeGrantAccessAction(form(entries));
    assert.ok(result, "the action returns a message or redirects");
    return result;
  } catch (err) {
    if (err instanceof Redirect) return { redirect: err.target };
    throw err;
  }
}

function reset(packages: string[], grants: string[]) {
  livePackages.clear();
  liveGrants.clear();
  revokedPackages.length = 0;
  revokedGrants.length = 0;
  grantRevokeFails = false;
  for (const id of packages) livePackages.add(id);
  for (const id of grants) liveGrants.add(id);
}

test("retry after the package was removed revokes the standalone grant that failed before", async () => {
  reset(["pkg-1"], ["grant-loose"]);
  const entries = [
    ["package_id", "pkg-1"],
    ["grant_id", "grant-loose"],
    ["confirm_revoke", "yes"],
    ["return_to", "/connect-an-app"],
  ] as const;

  // First try: the package revoke succeeds, the standalone grant revoke fails.
  // That is partial success, reported distinctly from total failure.
  grantRevokeFails = true;
  const first = await run(entries);
  assert.deepEqual(revokedPackages, ["pkg-1"]);
  assert.deepEqual(revokedGrants, []);
  assert.ok("redirect" in first, `expected a redirect, got ${JSON.stringify(first)}`);
  assert.match(first.redirect, /remove_error=/);
  assert.match(decodeURIComponent(first.redirect), /[Ss]ome/);

  // Retry with the same submission: the package is gone, but the grant is
  // still live, so it must be revoked and success reported — never
  // "already removed" while access is still live.
  grantRevokeFails = false;
  const second = await run(entries);
  assert.deepEqual(second, { redirect: "/connect-an-app?access_removed=yes" });
  assert.deepEqual(revokedGrants, ["grant-loose"]);
  assert.equal(liveGrants.size, 0);
});

test("a list with one already-removed grant still revokes the live grant", async () => {
  reset([], ["grant-live"]);
  const result = await run([
    ["grant_id", "grant-gone"],
    ["grant_id", "grant-live"],
    ["confirm_revoke", "yes"],
    ["return_to", "/apps/grant-live"],
  ]);
  assert.deepEqual(result, { redirect: "/apps/grant-live?access_removed=yes" });
  assert.deepEqual(revokedGrants, ["grant-live"]);
});

test("when everything in the submission is already removed it says so and revokes nothing", async () => {
  reset([], []);
  const result = await run([
    ["package_id", "pkg-gone"],
    ["grant_id", "grant-gone"],
    ["confirm_revoke", "yes"],
    ["return_to", "/connect-an-app"],
  ]);
  assert.deepEqual(result, { message: "That access was already removed." });
  assert.deepEqual(revokedPackages, []);
  assert.deepEqual(revokedGrants, []);
});
