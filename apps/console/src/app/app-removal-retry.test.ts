// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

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

Object.assign(globalThis, { React });
mock.module(new URL("./(console)/components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("./(console)/settings/remote-access-setting.tsx", import.meta.url).href, {
  namedExports: { RemoteAccessSetting: () => null },
});
mock.module(new URL("./(console)/settings/owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module(new URL("./(console)/sources/add/data-home.ts", import.meta.url).href, {
  namedExports: { dataHome: () => "server" },
});
mock.module(new URL("./(console)/connect/assistants.ts", import.meta.url).href, {
  namedExports: { namedAssistantName: () => "Assistant", selectedAssistant: () => undefined },
});
mock.module(new URL("./(console)/history/server-day.ts", import.meta.url).href, {
  namedExports: { readPersonZone: async () => "UTC" },
});
mock.module(new URL("./(console)/connect/load-connect.ts", import.meta.url).href, {
  namedExports: { loadConnect: async () => ({}) },
});
mock.module(new URL("./(console)/connect/refresh-connect.tsx", import.meta.url).href, {
  namedExports: { RefreshConnect: () => React.createElement("div", null, "connect") },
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
    ["pdpp_disposition", "keep"],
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
    ["pdpp_disposition", "keep"],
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
    ["pdpp_disposition", "keep"],
    ["return_to", "/connect-an-app"],
  ]);
  assert.deepEqual(result, { message: "That access was already removed." });
  assert.deepEqual(revokedPackages, []);
  assert.deepEqual(revokedGrants, []);
});

test("a confirmed removal with no disposition does not default to keep or revoke anything", async () => {
  reset(["pkg-1"], ["grant-live"]);
  const { ENDING_CHOICE_NEEDED } = await import("./(console)/apps/ending-disposition.ts");
  assert.deepEqual(await run([
    ["package_id", "pkg-1"],
    ["grant_id", "grant-live"],
    ["confirm_revoke", "yes"],
    ["return_to", "/apps/grant-live"],
  ]), { message: ENDING_CHOICE_NEEDED });
  assert.deepEqual(revokedPackages, []);
  assert.deepEqual(revokedGrants, []);
});

test("the return page tells a partial removal apart from total failure, without rendering the raw value", async () => {
  const { APP_ACCESS_REMOVAL_FAILED, APP_ACCESS_REMOVAL_PARTIAL, appAccessRemovalNotice } = await import(
    "./(console)/apps/app-action-words.ts"
  );
  assert.equal(appAccessRemovalNotice(APP_ACCESS_REMOVAL_PARTIAL), APP_ACCESS_REMOVAL_PARTIAL);
  assert.equal(appAccessRemovalNotice(APP_ACCESS_REMOVAL_FAILED), APP_ACCESS_REMOVAL_FAILED);
  assert.equal(appAccessRemovalNotice("<script>evil</script>"), APP_ACCESS_REMOVAL_FAILED);
  assert.equal(appAccessRemovalNotice(undefined), null);

  const { default: ConnectPage } = await import("./(console)/connect-an-app/page.tsx");
  const partial = renderToStaticMarkup(
    await ConnectPage({ searchParams: Promise.resolve({ remove_error: APP_ACCESS_REMOVAL_PARTIAL }) })
  );
  assert.match(partial, /Some access was removed, but some is still in place\. Try again\./);
  assert.ok(!partial.includes(APP_ACCESS_REMOVAL_FAILED), "partial removal is not reported as total failure");

  const forged = renderToStaticMarkup(
    await ConnectPage({ searchParams: Promise.resolve({ remove_error: "<script>evil</script>" }) })
  );
  assert.match(forged, /Access could not be removed\. Try again\./);
  assert.ok(!forged.includes("evil"), "the raw remove_error value is never rendered");

  const removed = renderToStaticMarkup(
    await ConnectPage({ searchParams: Promise.resolve({ access_removed: "yes" }) })
  );
  assert.match(removed, /Access removed\./);
});

test("the technical return page renders the same sanitized partial-vs-failed notice", async () => {
  const source = await readFile(new URL("./(console)/connect-an-app/technical/page.tsx", import.meta.url), "utf8");
  assert.match(source, /appAccessRemovalNotice\(params\.remove_error\)/);
});
