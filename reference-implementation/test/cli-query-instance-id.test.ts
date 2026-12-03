// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { runQuery } from "../cli/commands/query.ts";
import { PdppUsageError } from "../cli/lib/errors.ts";

// The server takes an instance handle (`instance_id`) on record detail only; list reads answer 400 "Unsupported
// query parameter: instance_id". So `pdpp query get` takes --instance-id and the other subcommands refuse it.

const BASE = ["--rs-url", "https://rs.test", "--token", "query-token"];

async function withFetch<T>(body: (calls: URL[]) => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  const calls: URL[] = [];
  globalThis.fetch = (input) => {
    calls.push(new URL(input instanceof Request ? input.url : input));
    return Promise.resolve(
      new Response(JSON.stringify({ object: "record", data: { id: "messages:a/b/🧭" } }), {
        headers: { "content-type": "application/json" },
        status: 200,
      })
    );
  };
  try {
    return await body(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("query get sends the opaque instance handle and preserves encoded keys", () =>
  withFetch(async (calls) => {
    const instanceId = "opaque/a+b?z=1";
    await runQuery(["get", "messages", "messages:a/b/🧭", ...BASE, "--instance-id", instanceId]);
    assert.deepEqual(
      calls.map((url) => [url.pathname, url.searchParams.get("instance_id"), url.searchParams.has("connection_id")]),
      [["/v1/streams/messages/records/messages%3Aa%2Fb%2F%F0%9F%A7%AD", instanceId, false]]
    );
  }));

test("query get trims a padded handle before sending it", () =>
  withFetch(async (calls) => {
    await runQuery(["get", "messages", "m1", ...BASE, "--instance-id", "  inst_v1_x "]);
    assert.equal(calls[0]?.searchParams.get("instance_id"), "inst_v1_x");
    await runQuery(["get", "messages", "m1", ...BASE, "--instance-id=  inst_v1_y "]);
    assert.equal(calls[1]?.searchParams.get("instance_id"), "inst_v1_y");
  }));

test("query get without --instance-id sends no selector", () =>
  withFetch(async (calls) => {
    await runQuery(["get", "messages", "m1", ...BASE]);
    assert.equal(calls[0]?.searchParams.has("instance_id"), false);
  }));

test("query refuses an empty, missing, repeated or conflicting handle before any fetch", () =>
  withFetch(async (calls) => {
    for (const selectorArgs of [
      ["--instance-id", ""],
      ["--instance-id", "   "],
      ["--instance-id"],
      ["--instance-id", "opaque-a", "--instance-id", "opaque-b"],
      ["--instance-id", "opaque-a", "--instance-id=opaque-b"],
    ]) {
      await assert.rejects(runQuery(["get", "messages", "m1", ...BASE, ...selectorArgs]), PdppUsageError);
    }
    assert.equal(calls.length, 0);
  }));

test("query refuses near-miss and unknown flags instead of dropping them and widening the read", () =>
  withFetch(async (calls) => {
    for (const flags of [
      ["--instance-ids=inst_v1_x"],
      ["--instance-id-foo", "inst_v1_x"],
      ["--instanceid", "inst_v1_x"],
      ["--instance_id", "inst_v1_x"],
      ["--instance", "inst_v1_x"],
      ["--connection-id", "cin_a"],
    ]) {
      await assert.rejects(
        runQuery(["get", "messages", "m1", ...BASE, ...flags]),
        (error: unknown) => error instanceof PdppUsageError && /Unknown flag/.test(error.message),
        `refused: ${flags.join(" ")}`
      );
    }
    assert.equal(calls.length, 0);
  }));

for (const [subcommand, args] of [
  ["streams", []],
  ["records", ["messages"]],
] as const) {
  test(`query ${subcommand} refuses --instance-id: the server takes a handle on record detail only`, () =>
    withFetch(async (calls) => {
      await assert.rejects(
        runQuery([subcommand, ...args, ...BASE, "--instance-id", "inst_v1_x"]),
        (error: unknown) => error instanceof PdppUsageError && /Unknown flag: --instance-id/.test(error.message)
      );
      assert.equal(calls.length, 0, "nothing is sent, so no 400 comes back");
    }));
}

test("query get keeps a handle that contains equals signs, in either flag form", () =>
  withFetch(async (calls) => {
    await runQuery(["get", "messages", "m1", ...BASE, "--instance-id=a=b=="]);
    await runQuery(["get", "messages", "m1", ...BASE, "--instance-id", "c=d=="]);
    assert.deepEqual(
      calls.map((url) => url.searchParams.get("instance_id")),
      ["a=b==", "c=d=="]
    );
  }));
