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
async function connectOnDesktop(serverAddress: ServerAddress) {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/connect?app=chatgpt" });
  const previousFetch = globalThis.fetch;
  Object.assign(globalThis, { React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const reads: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    reads.push(url);
    return new Response(JSON.stringify(url.includes("/api/reachability") ? { ok: true, data: { passwordSet: false } } : {}), { status: 200 });
  };
  const initial: ConnectModel = { apps: [], heldKinds: [], heldSources: [], readFailed: false, serverAddress, waited: [] };
  const container = dom.window.document.querySelector("#root")!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <RefreshConnect appId="chatgpt" desktop initial={initial} remoteAccess={<div data-testid={HOST_SETUP}>Remote access</div>} />,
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

test("an admin of a desktop-run server sees the password step and the remote-access panel", async () => {
  const seen = await connectOnDesktop({ ...base });
  assert.match(seen.text, /Set a password/);
  assert.equal(seen.hostSetupShown, true);
  // The password step and the stay-on notice both read the remote-access state; nothing else of it is read.
  assert.deepEqual([...new Set(seen.adminReads)], ["/api/reachability/state"]);
});

test("a member of a desktop-run server is shown no host setup and makes no admin-only read", async () => {
  const seen = await connectOnDesktop({ ...base, member: true });
  assert.doesNotMatch(seen.text, /Set a password|could not check whether a password/);
  assert.equal(seen.hostSetupShown, false);
  assert.deepEqual(seen.adminReads, []);
  assert.match(seen.text, /Connect ChatGPT/);
});

test("a person whose role could not be read is shown no host setup either", async () => {
  const seen = await connectOnDesktop({ ...base, unread: true });
  assert.doesNotMatch(seen.text, /Set a password|could not check whether a password/);
  assert.equal(seen.hostSetupShown, false);
  assert.deepEqual(seen.adminReads, []);
});
