// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const AS_URL = "http://as.internal";

class Redirect extends Error {
  constructor(readonly target: string) {
    super(`redirect ${target}`);
  }
}

const calls: { fetches: { auth: string | null; body: unknown; method: string; url: string }[]; packages: string[][]; access: string[] } = {
  access: [],
  fetches: [],
  packages: [],
};
let missingGrant = false;
let grantReadFailed = false;
let timelineMissing = false;
let accessMissing = false;
let queriedGrants: string[] = [];

mock.module("next/cache", { namedExports: { revalidatePath: () => {} } });
mock.module("next/navigation", {
  namedExports: {
    redirect: (target: string) => {
      throw new Redirect(target);
    },
  },
});

test("missing app access is refused in place without revoking", async () => {
  missingGrant = true;
  calls.fetches = [];
  const { revokeGrantAccessAction } = await import("./revoke-action.ts");
  const result = await revokeGrantAccessAction(form([["grant_id", "missing"], ["confirm_revoke", "yes"], ["pdpp_disposition", "keep"], ["return_to", "/apps/missing"]]));
  assert.deepEqual(result, { message: "That access was already removed." });
  assert.deepEqual(calls.fetches, []);
  missingGrant = false;
});
mock.module("../../lib/dashboard-access.ts", {
  namedExports: {
    requireDashboardAccess: async (path: string) => {
      calls.access.push(path);
    },
  },
});
mock.module("../../lib/owner-token.ts", {
  namedExports: { referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init), getAsInternalUrl: () => AS_URL, getOwnerToken: async () => "owner-token" },
});
mock.module("../../lib/ref-client.ts", {
  namedExports: {
    getGrantTimeline: async (id: string, options: { signal: AbortSignal }) => {
      assert.ok(options.signal instanceof AbortSignal);
      if (grantReadFailed) throw new DOMException("Timed out", "TimeoutError");
      queriedGrants.push(id);
      return missingGrant || timelineMissing ? null : { id };
    },
    listAppAccess: async () => ({ data: missingGrant || accessMissing ? [] : [{ sources: [{ grant_ids: ["other-1", "other-2", "other-3", "other-4", "other-5", ...queriedGrants] }] }] }),
    getGrantPackage: async (id: string) => ({ grant_package_id: id }),
    revokeGrantPackage: async (packageId: string, disposition: string) => {
      calls.packages.push([packageId, disposition]);
    },
  },
});

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  calls.fetches.push({ auth: headers.get("authorization"), body: JSON.parse(String(init?.body)), method: init?.method ?? "GET", url: String(input) });
  return new Response("{}", { status: 200 });
}) as typeof fetch;


function form(entries: readonly (readonly [string, string])[]): FormData {
  const data = new FormData();
  for (const [name, value] of entries) data.append(name, value);
  return data;
}

async function run(entries: readonly (readonly [string, string])[]): Promise<string> {
  calls.access = [];
  calls.fetches = [];
  calls.packages = [];
  queriedGrants = [];
  const { revokeGrantAccessAction } = await import("./revoke-action.ts");
  try {
    await revokeGrantAccessAction(form(entries));
  } catch (err) {
    if (err instanceof Redirect) return err.target;
    throw err;
  }
  assert.fail("the action always ends in a redirect");
}

test("one access is removed through POST /grants/{access id}/revoke with the owner bearer", async () => {
  const target = await run([
    ["grant_id", "grant-abc"],
    ["confirm_revoke", "yes"], ["pdpp_disposition", "keep"],
    ["return_to", "/apps/grant-abc"],
  ]);
  // RAISE-RULES 5: removal acts only after the confirmation and the owner check.
  assert.deepEqual(calls.access, ["/apps/grant-abc"]);
  assert.deepEqual(calls.fetches, [
    { auth: "Bearer owner-token", body: { pdpp_disposition: "keep" }, method: "POST", url: `${AS_URL}/grants/grant-abc/revoke` },
  ]);
  assert.deepEqual(calls.packages, []);
  assert.equal(target, "/apps/grant-abc?access_removed=yes");
});

test("the last grant in a large account is found by exact ID and removed", async () => {
  const target = await run([["grant_id", "grant-last"], ["confirm_revoke", "yes"], ["pdpp_disposition", "keep"], ["return_to", "/apps/grant-last"]]);
  assert.equal(target, "/apps/grant-last?access_removed=yes");
  assert.equal(calls.fetches[0]?.url, `${AS_URL}/grants/grant-last/revoke`);
});

test("a failed grant read does not claim access was removed", async () => {
  grantReadFailed = true;
  calls.fetches = [];
  try {
    const { revokeGrantAccessAction } = await import("./revoke-action.ts");
    const result = await revokeGrantAccessAction(form([["grant_id", "grant-last"], ["confirm_revoke", "yes"], ["pdpp_disposition", "keep"]]));
    assert.deepEqual(result, { message: "Access could not be removed. Try again." });
    assert.deepEqual(calls.fetches, []);
  } finally { grantReadFailed = false; }
});

test("a grant without a timeline is checked against the authoritative access list", async () => {
  timelineMissing = true;
  try {
    const target = await run([["grant_id", "grant-last"], ["confirm_revoke", "yes"], ["pdpp_disposition", "keep"], ["return_to", "/apps/grant-last"]]);
    assert.equal(target, "/apps/grant-last?access_removed=yes");
    assert.equal(calls.fetches[0]?.url, `${AS_URL}/grants/grant-last/revoke`);
  } finally { timelineMissing = false; }
});

test("an old timeline does not make a removed grant appear present", async () => {
  accessMissing = true;
  calls.fetches = [];
  try {
    const { revokeGrantAccessAction } = await import("./revoke-action.ts");
    const result = await revokeGrantAccessAction(form([["grant_id", "missing"], ["confirm_revoke", "yes"], ["pdpp_disposition", "keep"]]));
    assert.deepEqual(result, { message: "That access was already removed." });
    assert.deepEqual(calls.fetches, []);
  } finally { accessMissing = false; }
});

test("without the confirmation field nothing is removed", async () => {
  const target = await run([
    ["grant_id", "grant-abc"],
    ["return_to", "/apps/grant-abc"],
  ]);
  assert.deepEqual(calls.fetches, []);
  assert.deepEqual(calls.packages, []);
  assert.equal(target, "/apps/grant-abc");
});

test("without an answer about the data nothing is removed", async () => {
  calls.fetches = [];
  calls.packages = [];
  const { revokeGrantAccessAction } = await import("./revoke-action.ts");
  const result = await revokeGrantAccessAction(form([["grant_id", "grant-abc"], ["package_id", "pkg-1"], ["confirm_revoke", "yes"]]));
  assert.deepEqual(result, { message: "Choose what happens to the data it already has." });
  assert.deepEqual([calls.fetches, calls.packages], [[], []]);
});

test("a whole app removes its packages through the package revoke and loose access one by one", async () => {
  const target = await run([
    ["package_id", "pkg-1"],
    ["grant_id", "grant-loose"],
    ["confirm_revoke", "yes"], ["pdpp_disposition", "keep"],
    ["return_to", "/connect-an-app"],
  ]);
  assert.deepEqual(calls.packages, [["pkg-1", "keep"]]);
  assert.deepEqual(
    calls.fetches.map((call) => call.url),
    [`${AS_URL}/grants/grant-loose/revoke`]
  );
  assert.equal(target, "/connect-an-app?access_removed=yes");
});

test("an unknown return address falls back to Apps", async () => {
  const target = await run([
    ["grant_id", "grant-abc"],
    ["confirm_revoke", "yes"], ["pdpp_disposition", "keep"],
    ["return_to", "https://elsewhere.example/"],
  ]);
  assert.equal(target, "/apps?access_removed=yes");
});

test("a failed removal returns with one plain sentence", async () => {
  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
  const target = await run([
    ["grant_id", "grant-abc"],
    ["confirm_revoke", "yes"], ["pdpp_disposition", "keep"],
    ["return_to", "/apps/grant-abc"],
  ]);
  assert.match(target, /^\/apps\/grant-abc\?remove_error=/);
});

test("the action is a server action", async () => {
  const src = await readFile(`${HERE}revoke-action.ts`, "utf8");
  assert.match(src, /^"use server"/);
});
