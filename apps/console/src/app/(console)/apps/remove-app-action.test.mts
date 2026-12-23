// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { EndAccessInput } from "../lib/ref-client.ts";

const source = { kind: "connector" as const, id: "gmail", connector_id: "gmail", connection_id: "mail" };
const other = { ...source, connection_id: "work" };
const row = (from: typeof source, ids: string[]) => ({ source: from, active_grant_ids: ids });
let apps: { client_id: string; sources: ReturnType<typeof row>[] }[] = [];
const endings: EndAccessInput[] = [];
const paths: string[] = [];
let exception: Error | undefined;
let endingError: Error | undefined;

class RefNotFoundError extends Error {}
class RefRequestError extends Error {
  constructor(readonly status: number, readonly bodyText: string) {
    super("request failed");
  }
}
mock.module("next/cache", { namedExports: { revalidatePath: (path: string) => paths.push(path) } });
mock.module("../lib/dashboard-access.ts", {
  namedExports: { requireDashboardAccess: async (path: string) => paths.push(`owner:${path}`) },
});
mock.module("../lib/ref-client.ts", {
  namedExports: {
    RefNotFoundError,
    RefRequestError,
    reviewAccessEnding: async () => ({ grants: [] }),
    listAppAccess: async () => {
      if (exception) throw exception;
      return { data: apps };
    },
    endAccess: async (input: EndAccessInput) => {
      if (endingError) throw endingError;
      endings.push(input);
      return { complete: true, grants: [] };
    },
  },
});
const { removeAppAction, endAppAccessAction } = await import("./remove-app-action.ts");

const reset = () => {
  apps = [{ client_id: "one", sources: [row(source, ["a"]), row(other, ["b"])] }, { client_id: "two", sources: [row(source, ["c"])] }];
  endings.length = 0;
  paths.length = 0;
};

test("whole apps end in one call with the answer for each permission, behind the owner gate", async () => {
  reset();
  const result = await removeAppAction({ client_ids: ["one", "two"], shown_grant_ids: ["a", "b", "c", "ended"], pdpp_disposition: "delete" });
  assert.equal(result.ok, true);
  assert.deepEqual(endings, [{ action: "revoke", grant_ids: ["a", "b", "c"], dispositions: { a: "delete", b: "delete", c: "delete" } }]);
  assert.equal(paths[0], "owner:/apps");
});

test("one source ends only the permissions of that source", async () => {
  reset();
  assert.equal((await removeAppAction({ client_ids: ["one"], shown_grant_ids: ["a"], pdpp_disposition: "keep", source })).ok, true);
  assert.deepEqual(endings, [{ action: "revoke", grant_ids: ["a"], dispositions: { a: "keep" } }]);
});

test("a permission the page did not show ends nothing", async () => {
  reset();
  const result = await removeAppAction({ client_ids: ["one"], shown_grant_ids: ["a"], pdpp_disposition: "keep" });
  assert.equal(result.failureReason, "changed");
  assert.deepEqual(endings, []);
  assert.ok(paths.includes("/apps"), "the page reads the list again");
});

test("an app that is not the owner's, and a permission that covers another source, end nothing", async () => {
  reset();
  assert.equal((await removeAppAction({ client_ids: ["someone-else"], shown_grant_ids: [], pdpp_disposition: "keep" })).ok, false);
  apps = [{ client_id: "one", sources: [row(source, ["a"]), row(other, ["a"])] }];
  assert.equal((await removeAppAction({ client_ids: ["one"], shown_grant_ids: ["a"], pdpp_disposition: "keep", source })).ok, false);
  assert.deepEqual(endings, []);
});

test("a thrown failure never passes for a new permission, regardless of its words", async () => {
  reset();
  exception = new Error("New access was given while you were deciding.");
  try {
    const result = await removeAppAction({ client_ids: ["one"], shown_grant_ids: [], pdpp_disposition: "keep" });
    assert.equal(result.failureReason, "unknown");
  } finally {
    exception = undefined;
  }
});

test("a missing choice reads as an incomplete ending, so the list is shown again; other failures throw", async () => {
  reset();
  const input = { action: "disconnect_client" as const, client_id: "one", dispositions: {} };
  try {
    endingError = new RefRequestError(400, JSON.stringify({ error: { param: "dispositions" } }));
    assert.deepEqual(await endAppAccessAction(input), { complete: false, grants: [] });
    endingError = new RefRequestError(400, JSON.stringify({ error: { code: "invalid_request" } }));
    await assert.rejects(endAppAccessAction(input), /request failed/);
  } finally {
    endingError = undefined;
  }
});
