// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { allowLongUploads } from "./long-uploads.ts";

const MAX_MS = 200;
const UPLOAD = "/_ref/connectors/files/manual-upload-staged-artifact?file_name=a.zip";
const server = createServer((request, response) => {
  if (request.url?.includes("refused")) {
    request.resume();
    response.end("refused");
    return;
  }
  if (request.method === "GET") {
    setTimeout(() => response.end("late"), 3 * MAX_MS);
    return;
  }
  request.resume().on("end", () => response.end("whole")).on("error", () => undefined);
});

before(async () => {
  allowLongUploads(MAX_MS);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
after(() => server.close());

/** Whether the server hangs up on a body that keeps coming, a little at a time. */
function hangsUp(path: string, method: string): Promise<boolean> {
  return new Promise((resolve) => {
    const request = httpRequest({ agent: false, headers: { "transfer-encoding": "chunked" }, host: "127.0.0.1", method, path, port: (server.address() as AddressInfo).port });
    request.on("response", (response) => response.resume()).on("error", () => undefined);
    request.on("close", () => { clearInterval(more); clearTimeout(end); resolve(true); });
    request.write("first");
    const more = setInterval(() => request.write("more"), MAX_MS / 10);
    const end = setTimeout(() => { clearInterval(more); request.removeAllListeners("close").destroy(); resolve(false); }, 6 * MAX_MS);
  });
}

/** Sends a piece every `everyMs` for longer than the limit. The answer, or "ended" when the server hangs up. */
function slowly(path: string, everyMs: number, method = "POST"): Promise<string> {
  return new Promise((resolve) => {
    const request = httpRequest({ agent: false, host: "127.0.0.1", method, path, port: (server.address() as AddressInfo).port });
    request.on("error", () => resolve("ended"));
    request.on("response", (response) => {
      let body = "";
      response.on("data", (chunk: Buffer) => { body += chunk; }).on("end", () => resolve(body));
    });
    if (method === "GET") {
      request.end();
      return;
    }
    request.write("first");
    const more = setInterval(() => request.write("more"), everyMs);
    setTimeout(() => { clearInterval(more); request.end(); }, 4 * MAX_MS);
  });
}

test("an upload that makes progress may take longer than the limit, and no other request may", async () => {
  const [upload, blob, silent, ordinary, answer] = await Promise.all([
    slowly(UPLOAD, MAX_MS / 10),
    slowly("/v1/blobs?stream=attachments", MAX_MS / 10),
    slowly(UPLOAD, 10 * MAX_MS),
    slowly("/owner/login", MAX_MS / 10),
    slowly("/events", 0, "GET"),
  ]);
  assert.equal(upload, "whole");
  assert.equal(blob, "whole");
  assert.equal(silent, "ended", "an upload that stops is ended");
  assert.equal(ordinary, "ended");
  assert.equal(answer, "late", "a slow answer is not a slow request");
  assert.equal(server.requestTimeout, 0);
  assert.equal(server.headersTimeout, 60_000);
});

test("only an upload that still waits for its answer may take longer", async () => {
  assert.deepEqual(await Promise.all([hangsUp(UPLOAD, "DELETE"), hangsUp(`${UPLOAD}&refused`, "POST")]), [true, true]);
});
