// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { exports: {} });
mock.module(new URL("./server-unreachable-view.tsx", import.meta.url).href, { exports: { ServerUnreachableView: () => React.createElement("p", null, "DataConnect can’t reach its server") } });
const modules = import("./server-unreachable.tsx");

function withReadyFile(readyFile: string | undefined, run: () => void) {
  const previous = process.env.PDPP_REFERENCE_READY_FILE;
  if (readyFile === undefined) delete process.env.PDPP_REFERENCE_READY_FILE;
  else process.env.PDPP_REFERENCE_READY_FILE = readyFile;
  try { run(); }
  finally {
    if (previous === undefined) delete process.env.PDPP_REFERENCE_READY_FILE;
    else process.env.PDPP_REFERENCE_READY_FILE = previous;
  }
}

test("the outage notice says the server is starting until its ready file exists", async () => {
  const { ServerUnreachable } = await modules;
  const readyFile = path.join(mkdtempSync(path.join(tmpdir(), "pdpp-starting-")), "ready");
  withReadyFile(readyFile, () => {
    const html = renderToStaticMarkup(React.createElement(ServerUnreachable));
    assert.match(html, /Starting up/);
    assert.match(html, /The data service is warming up\./);
    assert.match(html, /href=""[^>]*>Reload</);
    assert.doesNotMatch(html, /can’t reach its server/);
  });
  writeFileSync(readyFile, "");
  withReadyFile(readyFile, () => {
    const html = renderToStaticMarkup(React.createElement(ServerUnreachable));
    assert.match(html, /can’t reach its server/);
    assert.doesNotMatch(html, /Starting up/);
  });
  withReadyFile(undefined, () => {
    assert.match(renderToStaticMarkup(React.createElement(ServerUnreachable)), /can’t reach its server/);
  });
});

test("Explore checks the owner session inside its outage handling", async () => {
  const page = await readFile(new URL("../explore/page.tsx", import.meta.url), "utf8");
  const verify = page.indexOf("await verifyDashboardSession()");
  assert.ok(page.indexOf("  try {", page.indexOf("requestedOrder")) < verify);
  assert.ok(verify < page.indexOf("catch (err)"));
});
