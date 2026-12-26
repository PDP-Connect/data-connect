// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { ConnectModel } from "./load-connect.ts";
import { RefreshConnect } from "./refresh-connect.tsx";
import type { ServerAddress } from "./server-address.ts";

// An address no assistant can use is where Connect asks for host setup, so the remote-access panel is in play.
const base = { kind: "unknown" } as const;
const HOST_SETUP = "host-setup-panel";

/** Renders Connect for a desktop-run server and reports what the person sees and which admin-only reads it made. */
async function connectOnDesktop(serverAddress: ServerAddress, answer: unknown = { ok: true, data: { passwordSet: false } }, appId = "chatgpt") {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/connect?app=chatgpt" });
  const previousFetch = globalThis.fetch;
  Object.assign(globalThis, { React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const reads: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    reads.push(url);
    return new Response(JSON.stringify(url.includes("/api/reachability") ? answer : {}), { status: 200 });
  };
  const initial: ConnectModel = { apps: [], readFailed: false, serverAddress, waited: [] };
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <RefreshConnect appId={appId} desktop openedHere initial={initial} remoteAccess={<div data-testid={HOST_SETUP}>Remote access</div>} />,
      );
    });
    return {
      text: container.textContent ?? "",
      hostSetupShown: container.querySelector(`[data-testid="${HOST_SETUP}"]`) !== null,
      adminReads: reads.filter((url) => url.includes("/api/reachability")),
    };
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
    dom.window.close();
  }
}

test("an admin of a desktop-run server sees the password step, and the remote-access panel once a password is set", async () => {
  const seen = await connectOnDesktop({ ...base });
  assert.match(seen.text, /Choose a password/);
  assert.match(seen.text, /Get an address ChatGPT can reach/);
  assert.equal(seen.hostSetupShown, false, "the panel would ask for the password a second time");
  assert.equal((await connectOnDesktop({ ...base }, { ok: true, data: { passwordSet: true } })).hostSetupShown, true);
  // The password step and the stay-on notice both read the remote-access state; nothing else of it is read.
  assert.deepEqual([...new Set(seen.adminReads)], ["/api/reachability/state"]);
});

test("a member of a desktop-run server is shown no host setup and makes no admin-only read", async () => {
  const seen = await connectOnDesktop({ ...base, member: true });
  assert.doesNotMatch(seen.text, /Choose a password|could not check whether a password/);
  assert.equal(seen.hostSetupShown, false);
  assert.deepEqual(seen.adminReads, []);
  assert.match(seen.text, /Connect ChatGPT/);
});

test("a person whose role could not be read is shown no host setup either", async () => {
  const seen = await connectOnDesktop({ ...base, unread: true });
  assert.doesNotMatch(seen.text, /Choose a password|could not check whether a password/);
  assert.equal(seen.hostSetupShown, false);
  assert.deepEqual(seen.adminReads, []);
});

// Row 22: one cause (DataConnect is not running) is said once, in place of the steps, never as a failure per step.
test("when DataConnect is not running the page says so once, in place of the steps, with Try again", async () => {
  const seen = await connectOnDesktop({ ...base }, { ok: false, code: "host_supervisor_unavailable", message: "x" });
  const sentence = "DataConnect can’t check remote access right now. Quit DataConnect and open it again.";
  assert.equal(seen.text.split(sentence).length - 1, 1, "the cause is said once");
  assert.match(seen.text, /Connect ChatGPT/);
  assert.match(seen.text, /Try again/);
  assert.doesNotMatch(seen.text, /could not check whether a password|Choose a password|Get an address|Add DataConnect in|background service|computer that hosts/);
  assert.equal(seen.hostSetupShown, false, "no step draws a failure of its own");
});

test("an assistant on this computer can be added while remote access cannot be checked", async () => {
  const down = { ok: false, code: "host_supervisor_unavailable", message: "x" };
  const here = { kind: "this-computer", address: "http://localhost:7664", mcpUrl: "http://localhost:7664/mcp" } as const;
  for (const [appId, step] of [["claude-desktop", /You need the Claude app on this computer\. Sign in there first\./], ["claude-code", /claude mcp add/], ["codex", /codex mcp add/]] as const) {
    const seen = await connectOnDesktop(here, down, appId);
    assert.doesNotMatch(seen.text, /can’t check remote access right now/, appId);
    assert.match(seen.text, step, appId);
  }
  const needsAddress = await connectOnDesktop({ ...base }, down, "claude-code");
  assert.match(needsAddress.text, /can’t check remote access right now/, "with no address there is nothing to add yet");
});

test("a failed read that is not the service being down keeps the steps and the password step's own words", async () => {
  const seen = await connectOnDesktop({ ...base }, { ok: false, code: "internal_error", message: "x" });
  assert.match(seen.text, /could not check whether a password is set/);
  assert.doesNotMatch(seen.text, /can’t check remote access right now/);
});
