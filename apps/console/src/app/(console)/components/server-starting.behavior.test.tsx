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
mock.module(new URL("./live-poller.tsx", import.meta.url).href, { exports: { LivePoller: ({ enabled, intervalMs }: { enabled: boolean; intervalMs?: number }) => React.createElement("i", { "data-poller": String(enabled), "data-interval": intervalMs }) } });
mock.module(new URL("../lib/verify-session.ts", import.meta.url).href, { exports: { verifyDashboardSession: async () => { await verification(); } } });
mock.module(new URL("./recordroom-shell-with-palette.tsx", import.meta.url).href, { exports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) } });
let verification: () => Promise<void> = async () => undefined;
const modules = Promise.all([import("./server-unreachable.tsx"), import("../lib/owner-token.ts"), import("../explore/page.tsx")]);
const STARTING = /Starting up/;
const WARMING = /The data service is warming up\./;
const RELOAD = /<button[^>]*>Try again</;
const UNREACHABLE = /can’t reach its server/;
const POLLER = /data-poller="true"/;

interface Attempt { id: string; ageSeconds: number; deadlineSeconds?: number }
interface Files { preparingNote?: string; readyAttempt?: string; start?: Attempt; startConfigured?: boolean }

/** Start and ready files as a supervisor leaves them; returns the environment that names them. */
function environment({ preparingNote, readyAttempt, start, startConfigured = true }: Files): Record<string, string | undefined> {
  const directory = mkdtempSync(path.join(tmpdir(), "pdpp-starting-"));
  const startFile = path.join(directory, "start");
  const readyFile = path.join(directory, "ready");
  if (start) {
    writeFileSync(startFile, JSON.stringify({ attempt: start.id, started_at: new Date(Date.now() - start.ageSeconds * 1000).toISOString(), ...(start.deadlineSeconds === undefined ? {} : { startup_deadline_seconds: start.deadlineSeconds }) }));
  }
  if (readyAttempt) {
    writeFileSync(readyFile, JSON.stringify({ attempt: readyAttempt }));
  }
  const preparingFile = path.join(directory, "preparing");
  if (preparingNote) {
    writeFileSync(preparingFile, `${preparingNote}\n`);
  }
  return { PDPP_REFERENCE_PREPARING_FILE: preparingFile, PDPP_REFERENCE_READY_FILE: readyFile, PDPP_REFERENCE_START_FILE: startConfigured ? startFile : undefined, PDPP_REFERENCE_STARTUP_DEADLINE_SECONDS: undefined };
}

function withEnv<T>(env: Record<string, string | undefined>, run: () => T): T {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) { delete process.env[key]; } else { process.env[key] = value; }
  }
  try { return run(); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) { delete process.env[key]; } else { process.env[key] = value; }
    }
  }
}

async function markup(files: Files) {
  const [{ ServerUnreachable }] = await modules;
  return withEnv(environment(files), () => renderToStaticMarkup(React.createElement(ServerUnreachable)));
}

test("the outage notice says the server is starting for a recorded start attempt still inside the deadline", async () => {
  const html = await markup({ start: { id: "b", ageSeconds: 5 } });
  assert.match(html, STARTING);
  assert.match(html, WARMING);
  assert.match(html, RELOAD);
  assert.doesNotMatch(html, UNREACHABLE);
});

test("the starting view refreshes itself, so it changes without a click", async () => {
  const html = await markup({ start: { id: "b", ageSeconds: 5 } });
  assert.match(html, POLLER);
  assert.match(html, /data-interval="2000"/);
});

test("a console restart with the server down and no fresh start attempt shows unreachable", async () => {
  // The server went down ten minutes ago; only the console restarted just now.
  const html = await markup({ start: { id: "a", ageSeconds: 600 } });
  assert.match(html, UNREACHABLE);
  assert.doesNotMatch(html, STARTING);
});

test("a supervisor-recorded deadline keeps a long start (a big store building its lookups once) on Starting, never on unreachable", async () => {
  // Without the recorded deadline, 300 s is past the 120 s default.
  assert.match(await markup({ start: { id: "b", ageSeconds: 300 } }), UNREACHABLE);
  assert.match(await markup({ start: { id: "b", ageSeconds: 300, deadlineSeconds: 600 } }), STARTING);
  // It only lengthens the wait: a started attempt older than its recorded deadline is unreachable again.
  assert.match(await markup({ start: { id: "b", ageSeconds: 700, deadlineSeconds: 600 } }), UNREACHABLE);
  // A shorter recorded value does not shorten the default.
  assert.match(await markup({ start: { id: "b", ageSeconds: 60, deadlineSeconds: 10 } }), STARTING);
});

// The server writes these words (reference-implementation/server/preparing-records-marker.ts, pinned there); this pins
// that the console shows them, in its own page and in the proxy's startup page.
const PREPARING_SENTENCE = "Preparing your records. This happens once and can take a minute.";

test("while the server prepares a large store, Starting says why, once, in plain words", async () => {
  const html = await markup({ preparingNote: PREPARING_SENTENCE, start: { id: "b", ageSeconds: 5 } });
  assert.match(html, STARTING);
  assert.ok(html.includes(PREPARING_SENTENCE), html);
  assert.doesNotMatch(html, UNREACHABLE);
  assert.equal(html.split(PREPARING_SENTENCE).length - 1, 1);
});

test("without the note, Starting stays as it was", async () => {
  const html = await markup({ start: { id: "b", ageSeconds: 5 } });
  assert.doesNotMatch(html, /Preparing your records/);
});

test("a note left behind does not turn an outage into Starting", async () => {
  const html = await markup({ preparingNote: PREPARING_SENTENCE, start: { id: "a", ageSeconds: 600 } });
  assert.match(html, UNREACHABLE);
  assert.doesNotMatch(html, /Preparing your records/);
});

test("a ready file from an older attempt does not count as this attempt being ready", async () => {
  assert.match(await markup({ readyAttempt: "a", start: { id: "b", ageSeconds: 5 } }), STARTING);
  assert.match(await markup({ readyAttempt: "b", start: { id: "b", ageSeconds: 5 } }), UNREACHABLE);
});

test("with no recorded start attempt the notice is unreachable, whatever the console's age", async () => {
  assert.match(await markup({}), UNREACHABLE);
  assert.match(await markup({ start: { id: "b", ageSeconds: 5 }, startConfigured: false }), UNREACHABLE);
});

async function explore() {
  const [,, { default: Page }] = await modules;
  return Page({ searchParams: Promise.resolve({}) });
}

test("Explore shows the starting notice, then the unreachable notice once the deadline passes", async () => {
  const [, { ReferenceServerUnreachableError }] = await modules;
  verification = async () => { throw new ReferenceServerUnreachableError("Cannot reach authorization server", undefined); };
  const element = await explore();
  const env = environment({ start: { id: "b", ageSeconds: 5 } });
  assert.match(withEnv(env, () => renderToStaticMarkup(element)), STARTING);
  assert.match(withEnv({ ...env, PDPP_REFERENCE_STARTUP_DEADLINE_SECONDS: "1" }, () => renderToStaticMarkup(element)), UNREACHABLE);
});

test("a signed-out request is still redirected to sign-in, not shown the outage notice", async () => {
  const redirect = Object.assign(Error("redirect"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
  verification = async () => { throw redirect; };
  await assert.rejects(explore(), (error) => error === redirect);
});
