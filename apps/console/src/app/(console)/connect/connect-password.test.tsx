// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectView } from "./connect-page.tsx";
import { CONNECT_PASSWORD_SET_FRAGMENT, passwordReturnUrl } from "../settings/password-gate.ts";
import { assistants } from "./assistants.ts";

Object.assign(globalThis, { React });
const address = { kind: "public", address: "https://example.test", mcpUrl: "https://example.test/mcp" } as const;
function render(password: "set" | "missing" | "unknown" | undefined, returned = false) {
  return renderToStaticMarkup(<ConnectView apps={[]} appId="claude-code" serverAddress={address} passwordGate={password === undefined ? undefined : { status: password, returned, setPassword: () => {}, checkAgain: () => {} }} />);
}
test("desktop password branches control the command", () => {
  assert.doesNotMatch(render("set"), /Choose a password/);
  assert.match(render("set"), /aria-label="Command"/);
  assert.match(render("missing"), /Choose a password/);
  assert.doesNotMatch(render("missing"), /aria-label="Command"/);
  assert.match(render("missing"), /Your browser asks for this password when you connect an app, and so does your phone\. Keep it where you can find it\. With remote access on, anyone with your address can reach the sign-in page, so choose one that is hard to guess\./);
  assert.match(render("unknown"), /DataConnect could not check whether a password is set\./);
  assert.match(render("unknown"), /Check again/);
  assert.match(render("unknown"), /aria-label="Command"/);
  assert.doesNotMatch(render(undefined), /Choose a password/);
  assert.match(render(undefined), /aria-label="Command"/);
  assert.match(render("set", true), /data-state="done"/);
  for (const assistant of assistants) {
    const html = renderToStaticMarkup(<ConnectView apps={[]} appId={assistant.id} openedHere serverAddress={address} passwordGate={{ status: "missing", returned: false, setPassword: () => {}, checkAgain: () => {} }} />);
    assert.match(html, /Choose a password/);
    assert.doesNotMatch(html, /aria-label="(?:Command|Server address)"/);
  }
  const local = renderToStaticMarkup(<ConnectView apps={[]} appId="claude-code" serverAddress={{ kind: "this-computer", address: "http://localhost:7664", mcpUrl: "http://localhost:7664/mcp" }} passwordGate={{ status: "missing", returned: false, setPassword: () => {}, checkAgain: () => {} }} />);
  assert.doesNotMatch(local, /aria-label="Command"/);
});
test("an assistant on the internet asks for the password once, and offers an address only after it", () => {
  const page = (status: "missing" | "set") => renderToStaticMarkup(<ConnectView apps={[]} appId="claude" remoteAccess={<p>THE WAYS</p>} serverAddress={{ kind: "this-computer", address: "http://127.0.0.1:7664", mcpUrl: "http://127.0.0.1:7664/mcp" }} passwordGate={{ status, returned: false, setPassword: () => {}, checkAgain: () => {} }} />);
  assert.doesNotMatch(page("missing"), /THE WAYS/, "remote access has its own password question");
  assert.match(page("missing"), /You choose how to get it once step 1 is done\./);
  assert.match(page("set"), /THE WAYS/);
});
test("password window returns to the selected Connect page", () => {
  assert.equal(passwordReturnUrl("/connect-an-app", "?app=claude-code", CONNECT_PASSWORD_SET_FRAGMENT), "/connect-an-app?app=claude-code#connect-password-set");
});
