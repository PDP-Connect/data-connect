// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
mock.module("server-only", { namedExports: {} });
const modules = Promise.all([import("./owner-token.ts"), import("./ref-client.ts"), import("./server-read.ts")]);
test("server reads retain typed outages and preserve navigation and unexpected errors", async () => {
  const [{ ReferenceServerUnreachableError }, { RefNotFoundError }, { readServerData, ServerReadTimeoutError }] = await modules;
  assert.deepEqual(await readServerData(Promise.resolve([])), { available: true, data: [] });
  assert.deepEqual(await readServerData(Promise.reject(new ServerReadTimeoutError("late"))), { available: false });
  const outage = new ReferenceServerUnreachableError("offline", undefined);
  assert.deepEqual(await readServerData(Promise.reject(outage)), { available: false });
  for (const error of [Error("unexpected"), Object.assign(Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" }), new RefNotFoundError("absent")]) {
    await assert.rejects(readServerData(Promise.reject(error)), cause => cause === error);
  }
});
test("a read can handle its expected refusal without swallowing unexpected failures", async () => {
  const [, { RefRequestError }, { readServerData }] = await modules;
  const inactive = new RefRequestError("Connection is paused", 400, "{}");
  const unexpected = new RefRequestError("Unexpected request failure", 400, "{}");
  const isUnavailable = (error: unknown) => error === inactive;
  assert.deepEqual(await readServerData(Promise.reject(inactive), isUnavailable), { available: false });
  await assert.rejects(readServerData(Promise.reject(unexpected), isUnavailable), (error) => error === unexpected);
});
test("optional reads tolerate only typed missing or gone responses", async () => {
  const [{ ReferenceServerUnreachableError, ResourceServerHttpError }, { RefNotFoundError }, { optionalServerData }] = await modules;
  for (const error of [new RefNotFoundError("missing"), new ResourceServerHttpError("/test", 404, "missing"), new ResourceServerHttpError("/test", 410, "gone")]) {
    assert.equal(await optionalServerData(Promise.reject(error)), null);
  }
  for (const error of [new ReferenceServerUnreachableError("offline", undefined), Error("unexpected"), new ResourceServerHttpError("/test", 403, "denied")]) {
    await assert.rejects(optionalServerData(Promise.reject(error)), cause => cause === error);
  }
});
