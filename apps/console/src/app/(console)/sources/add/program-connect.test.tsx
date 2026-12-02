// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

mock.module(new URL("./program-actions.ts", import.meta.url).href, {
  exports: { createProgramCommandAction() {}, readProgramProgressAction() {} },
});
globalThis.React = React;

async function render(view: import("./program-connect.tsx").ProgramView) {
  const { ProgramConnectBody } = await import("./program-connect.tsx");
  return renderToStaticMarkup(<ProgramConnectBody name="Practice source" onRetry={() => {}} onSetupHere={() => {}} view={view} />);
}

test("check-in directs the owner to run their first sync, and only sync unlocks the data link", async () => {
  const checkedIn = await render({ kind: "checked-in", command: "practice sync", issuedAt: "2026-12-01" });
  assert.match(checkedIn, /Waiting for the first sync/);
  assert.match(checkedIn, /Copy sync command/);
  assert.doesNotMatch(checkedIn, /practice sync/);
  assert.doesNotMatch(checkedIn, /See your data/);
  const synced = await render({ kind: "synced", connectionId: "test" });
  assert.match(synced, /href="\/sources\/test"[^>]*>See your data/);
});

test("a loopback address offers local setup and sends other computers to Remote access", async () => {
  const localOnly = await render({ kind: "local-only" });
  assert.match(localOnly, /Set up on this computer/);
  assert.match(localOnly, /href="\/settings\/remote-access"[^>]*>Remote access/);
  assert.doesNotMatch(localOnly, /program-command/);
});
