// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A long upload survives a lost connection, sends no part twice, and still stops when it should. */

import assert from "node:assert/strict";
import test from "node:test";
import { continueAfterLostConnection, retryBusyUpload } from "./continue-upload.ts";

const refused = (code: string) => Object.assign(new Error(code), { code });

/** A server that holds one place and refuses a part that does not start there. */
function server(answers: ("lost before" | "lost after" | "ok")[]) {
  let place = 0;
  let written = 0;
  return {
    get written() { return written; },
    read: async () => ({ place }),
    send: async () => {
      const answer = answers.shift() ?? "ok";
      if (answer === "lost before") throw new TypeError("Failed to fetch");
      if (place !== 0) throw refused("upload_offset_mismatch");
      place = 8;
      written++;
      if (answer === "lost after") throw new TypeError("Failed to fetch");
      return { place };
    },
  };
}

test("a part that never arrived is sent again", async () => {
  const world = server(["lost before", "lost before"]);
  assert.deepEqual(await continueAfterLostConnection({ ...world, signal: new AbortController().signal, waits: [0, 0] }), { place: 8 });
  assert.equal(world.written, 1);
});

test("a server that restarts gets the part when it is back", async () => {
  const world = server([]);
  const away = ["reference_unreachable", "reference_starting"];
  const send = async () => {
    const code = away.shift();
    if (code) throw refused(code);
    return world.send();
  };
  assert.deepEqual(await continueAfterLostConnection({ read: world.read, send, signal: new AbortController().signal, waits: [0, 0] }), { place: 8 });
  assert.equal(world.written, 1);
});

test("a part whose answer was lost is not written twice", async () => {
  const world = server(["lost after"]);
  assert.deepEqual(await continueAfterLostConnection({ ...world, signal: new AbortController().signal, waits: [0] }), { place: 8 });
  assert.equal(world.written, 1);
});

test("in the background it waits, and goes on when the page is in front again", async (t) => {
  const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  Object.assign(globalThis, { document: page });
  t.after(() => { Reflect.deleteProperty(globalThis, "document"); });
  const world = server(["lost before"]);
  const sending = continueAfterLostConnection({ ...world, signal: new AbortController().signal, waits: [0] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(world.written, 0);
  page.visibilityState = "visible";
  page.dispatchEvent(new Event("visibilitychange"));
  assert.deepEqual(await sending, { place: 8 });
});

test("a refusal, a used-up wait and a cancelled upload end it", async () => {
  const signal = new AbortController().signal;
  const read = async () => ({ place: 0 });
  await assert.rejects(continueAfterLostConnection({ read, send: async () => { throw refused("upload_offset_mismatch"); }, signal, waits: [0] }), /offset_mismatch/);
  await assert.rejects(continueAfterLostConnection({ read, send: async () => { throw refused("upload_disk_full"); }, signal, waits: [0] }), /disk_full/);
  await assert.rejects(continueAfterLostConnection({ read, send: async () => { throw refused("server_away"); }, signal, waits: [0] }), /server_away/);
  const cancelled = new AbortController();
  let sends = 0;
  const waiting = continueAfterLostConnection({ read, send: async () => { sends++; queueMicrotask(() => cancelled.abort()); throw new TypeError("Failed to fetch"); }, signal: cancelled.signal, waits: [60_000] });
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(sends, 1);
});

test("a busy begin is retried, and an ambiguous network failure is returned without another begin", async () => {
  const signal = new AbortController().signal;
  let begins = 0;
  assert.equal(await retryBusyUpload(async () => {
    if (++begins === 1) throw refused("upload_busy");
    return "started";
  }, signal), "started");
  await assert.rejects(retryBusyUpload(async () => {
    begins++;
    throw new TypeError("Failed to fetch");
  }, signal), TypeError);
  assert.equal(begins, 3);
});
