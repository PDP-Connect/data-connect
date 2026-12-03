// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
Object.assign(globalThis, { React });
mock.module("server-only", { exports: {} });
mock.module(new URL("./server-unreachable-view.tsx", import.meta.url).href, { exports: { ServerUnreachableView: () => React.createElement("p", null, "DataConnect can’t reach its server") } });
mock.module(new URL("../lib/verify-session.ts", import.meta.url).href, { exports: { verifyDashboardSession: async () => { await verification(); } } });
mock.module(new URL("./recordroom-shell-with-palette.tsx", import.meta.url).href, { exports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) } });
let verification: () => Promise<void> = async () => undefined;
const modules = Promise.all([import("./server-unreachable.tsx"), import("../lib/owner-token.ts"), import("../explore/page.tsx")]);
const STARTING = /Starting up/;
const WARMING = /The data service is warming up\./;
const RELOAD = /href=""[^>]*>Reload</;
const UNREACHABLE = /can’t reach its server/;

function withEnv(env: Record<string, string | undefined>, run: () => void) {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) { delete process.env[key]; } else { process.env[key] = value; }
  }
  try { run(); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) { delete process.env[key]; } else { process.env[key] = value; }
    }
  }
}

async function markup(readyFile: string | undefined, deadline?: string) {
  const [{ ServerUnreachable }] = await modules;
  let html = "";
  withEnv({ PDPP_REFERENCE_READY_FILE: readyFile, PDPP_REFERENCE_STARTUP_DEADLINE_SECONDS: deadline }, () => {
    html = renderToStaticMarkup(React.createElement(ServerUnreachable));
  });
  return html;
}

const missingReadyFile = () => path.join(mkdtempSync(path.join(tmpdir(), "pdpp-starting-")), "ready");

test("the outage notice says the server is starting while start-up is in progress", async () => {
  const html = await markup(missingReadyFile());
  assert.match(html, STARTING);
  assert.match(html, WARMING);
  assert.match(html, RELOAD);
  assert.doesNotMatch(html, UNREACHABLE);
});

test("a missing ready file past the start-up deadline shows the unreachable notice, not starting", async () => {
  const html = await markup(missingReadyFile(), "0");
  assert.match(html, UNREACHABLE);
  assert.doesNotMatch(html, STARTING);
});

test("a ready file, or none configured, shows the unreachable notice", async () => {
  const readyFile = missingReadyFile();
  writeFileSync(readyFile, "");
  assert.match(await markup(readyFile), UNREACHABLE);
  assert.match(await markup(undefined), UNREACHABLE);
});

async function explore() {
  const [,, { default: Page }] = await modules;
  return Page({ searchParams: Promise.resolve({}) });
}

test("Explore shows the outage notice when the session check cannot reach the server", async () => {
  const [, { ReferenceServerUnreachableError }] = await modules;
  verification = async () => { throw new ReferenceServerUnreachableError("Cannot reach authorization server", undefined); };
  let html = "";
  const readyFile = missingReadyFile();
  const element = await explore();
  withEnv({ PDPP_REFERENCE_READY_FILE: readyFile, PDPP_REFERENCE_STARTUP_DEADLINE_SECONDS: undefined }, () => { html = renderToStaticMarkup(element); });
  assert.match(html, STARTING);
  withEnv({ PDPP_REFERENCE_READY_FILE: readyFile, PDPP_REFERENCE_STARTUP_DEADLINE_SECONDS: "0" }, () => { html = renderToStaticMarkup(element); });
  assert.match(html, UNREACHABLE);
});

test("a signed-out request is still redirected to sign-in, not shown the outage notice", async () => {
  const redirect = Object.assign(Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
  verification = async () => { throw redirect; };
  await assert.rejects(explore(), (error) => error === redirect);
});
