// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { uploadsInProgress } from "../../../lib/uploads-in-progress.ts";

class FakeRequest {
  static failOn: "open" | "send" | null = null;
  static last: FakeRequest | null = null;
  upload: { onprogress?: unknown } = {};
  withCredentials = false;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onloadend: (() => void) | null = null;
  constructor() { FakeRequest.last = this; }
  open() { if (FakeRequest.failOn === "open") throw new Error("open failed"); }
  setRequestHeader() { /* not under test */ }
  send() { if (FakeRequest.failOn === "send") throw new Error("send failed"); }
}
Object.assign(globalThis, { XMLHttpRequest: FakeRequest, window: { location: { origin: "http://localhost" } } });
const modules = import("./manual-upload-form.tsx");
const send = async () => (await modules).sendRawFile("/upload", { name: "export.zip" } as File, { contentType: "application/zip", onProgress: () => undefined });

for (const failOn of ["open", "send"] as const) {
  test(`an upload whose request fails at ${failOn} does not stay counted as running`, async () => {
    FakeRequest.failOn = failOn;
    await assert.rejects(send(), new RegExp(`${failOn} failed`));
    assert.deepEqual(uploadsInProgress(), []);
  });
}

test("a started upload stays counted until the request ends", async () => {
  FakeRequest.failOn = null;
  const { sendRawFile } = await modules;
  const pending = sendRawFile("/upload", { name: "export.zip" } as File, { contentType: "application/zip", onProgress: () => undefined });
  assert.deepEqual(uploadsInProgress(), ["export.zip"]);
  FakeRequest.last?.onloadend?.();
  assert.deepEqual(uploadsInProgress(), []);
  pending.catch(() => undefined);
});

for (const event of ["onabort", "ontimeout"] as const) {
  test(`an upload that ends with ${event} rejects and releases its activity`, async () => {
    FakeRequest.failOn = null;
    const { sendRawFile } = await modules;
    const pending = sendRawFile("/upload", { name: "export.zip" } as File, { contentType: "application/zip", onProgress: () => undefined });
    assert.deepEqual(uploadsInProgress(), ["export.zip"]);
    const request = FakeRequest.last!;
    const handler = request[event];
    if (!handler) { request.onloadend?.(); assert.fail(`Missing ${event} handler`); }
    const rejected = assert.rejects(pending, /Manual upload/);
    request[event]?.();
    request.onloadend?.();
    await rejected;
    assert.deepEqual(uploadsInProgress(), []);
  });
}
