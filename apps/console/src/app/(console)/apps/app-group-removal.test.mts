// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { after, afterEach, mock, test } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/apps/x", pretendToBeVisual: true });
for (const name of [
  "window", "self", "document", "navigator", "HTMLElement", "Element", "Node", "Text", "Event", "KeyboardEvent",
  "MouseEvent", "CustomEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: name === "window" || name === "self" ? dom.window : dom.window[name as keyof typeof dom.window],
  });
}
const React = await import("react");
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true });
// biome-ignore lint/correctness/noUndeclaredDependencies: The workspace root supplies the same React test tools used by the existing consent runtime tests.
const { render, fireEvent, cleanup, waitFor, screen, within } = await import("@testing-library/react");
mock.module("next/navigation", { namedExports: { useRouter: () => ({ refresh() { return 0; } }), usePathname: () => "/apps" } });
let calls: { client_ids: string[] }[] = [];
mock.module("./remove-app-action.ts", {
  namedExports: {
    removeAppAction: (input: { client_ids: string[] }) => {
      calls.push(input);
      return Promise.resolve({ ok: true, message: null });
    },
  },
});
const { AppPage } = await import("./[grantId]/app-page.tsx");
const { groupGrantAccessByApp } = await import("./app-access.ts");
afterEach(() => {
  cleanup();
  calls = [];
});
after(() => dom.window.close());

const grant = (id: string) => ({
  source: { kind: "connector" as const, id: "gmail", connector_id: "gmail", connection_id: "mail" },
  kinds: ["messages"], in_force: true, first_issued_at: "2026-11-01T00:00:00Z", expires_at: null, stopped_at: null,
  stopped_reason: null, last_read_at: null, grant_ids: [id], active_grant_ids: [id], package_ids: [],
});
const registration = (clientId: string, returnHost: string) => ({
  client_id: clientId, client_name: "Claude", return_host: returnHost, return_host_from: "web_redirect", returns_to_this_computer: false,
  domain_control_verified: false, reads_last_7_days: 0, sources: [grant(`${clientId}-grant`)],
});
const fourteen = Array.from({ length: 14 }, (_, index) => registration(`cli_${index}`, "claude.ai"));
const verifiedClaude = { ...registration("https://claude.ai/oauth/mcp-oauth-client-metadata", "claude.ai"), domain_control_verified: true };
const apps = groupGrantAccessByApp([...fourteen, registration("cli_elsewhere", "lookalike.example")]);
const group = apps.find((app) => app.clientIds.length === 14);
assert.ok(group);
const nextToVerified = groupGrantAccessByApp([...fourteen, verifiedClaude]).find((app) => app.clientIds.length === 14);
assert.ok(nextToVerified);

test("Remove all ends every connection of the joined row and no other app", async () => {
  render(React.createElement(AppPage, { app: group }));
  assert.ok(screen.getByText("14 connections"));
  fireEvent.click(screen.getByRole("button", { name: "Remove all" }));
  const question = await screen.findByRole("alertdialog");
  fireEvent.click(within(question).getByRole("button", { name: "Remove all" }));
  await waitFor(() => assert.equal(calls.length, 1));
  assert.deepEqual(calls[0]?.client_ids, fourteen.map((registration) => registration.client_id));
  assert.ok(!calls[0]?.client_ids.includes("cli_elsewhere"));
});

test("a connection is removed on its own, and the others stay", async () => {
  render(React.createElement(AppPage, { app: group }));
  fireEvent.click(await screen.findByRole("button", { name: "Show all 14" }));
  fireEvent.click(screen.getAllByRole("button", { name: /More actions for Connected/ })[3]!);
  fireEvent.click(await screen.findByRole("menuitem", { name: /Remove Connected/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Remove connection" }));
  await waitFor(() => assert.equal(calls.length, 1));
  assert.deepEqual(calls[0]?.client_ids, ["cli_3"]);
});

test("the connections fold after three, and show all on request", async () => {
  render(React.createElement(AppPage, { app: group }));
  const shown = () => screen.queryAllByRole("button", { name: /More actions for Connected/ }).length;
  assert.equal(shown(), 3);
  fireEvent.click(screen.getByRole("button", { name: "Show all 14" }));
  assert.equal(shown(), 14);
  fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
  assert.equal(shown(), 3);
});

test("a group that returns to a verified address says so quietly, and Remove all is not the first control", async () => {
  render(React.createElement(AppPage, { app: nextToVerified }));
  const text = document.body.textContent ?? "";
  assert.match(text, /Returns to claude\.ai · not confirmed\./);
  assert.doesNotMatch(text, /couldn’t confirm who runs this app|If you don’t recognize it/);
  assert.doesNotMatch(text, /Another app also calls itself/);
  const removeAll = screen.getByRole("button", { name: "Remove all" });
  const firstConnection = screen.getAllByRole("button", { name: /More actions for Connected/ })[0]!;
  assert.ok(firstConnection.compareDocumentPosition(removeAll) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
});
