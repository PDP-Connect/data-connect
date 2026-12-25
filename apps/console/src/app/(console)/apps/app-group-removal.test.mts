// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { after, afterEach, mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { projectAppAccess } from "pdpp-reference-implementation/app-access";
import { grantDeletionLine, projectAppConnections } from "./app-presentation.ts";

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
const { buildAppPractice } = await import("./app-practice.ts");
const { render, fireEvent, cleanup, waitFor, screen, within } = await import("@testing-library/react");
mock.module("next/navigation", { namedExports: { useRouter: () => ({ refresh() { return 0; } }), usePathname: () => "/apps" } });
let calls: { client_ids: string[]; shown_grant_ids: readonly string[]; pdpp_disposition: string }[] = [];
let reviewCalls: string[] = [];
let endingCalls: { action: string; client_id?: string; dispositions: Record<string, string> }[] = [];
let failRemoval = false;
let failClient: string | undefined;
let failMessage = "No.";
let failureReason: "changed" | "unknown" | undefined;
let removalGate: Promise<void> | undefined;
let serverReview: ((clientId: string) => unknown[]) | undefined;
mock.module("./remove-app-action.ts", {
  namedExports: {
    reviewAppEndingAction: async (clientId: string) => {
      reviewCalls.push(clientId);
      if (serverReview) return { grants: serverReview(clientId) };
      return { grants: [{
        grant_id: `${clientId}-grant`, source_id: "gmail", issued_at: "2026-11-01T00:00:00Z",
        disposition_required: true, effect: "end", read_state: "active", stage: "offered",
        options: { keep: { statements: ["Keep the data already read."] }, delete: { statements: ["Request deletion."] } },
      }] };
    },
    endAppAccessAction: async (input: (typeof endingCalls)[number]) => {
      endingCalls.push(input);
      if ((failRemoval && failureReason !== "changed") || (failClient && input.client_id === failClient)) throw new Error(failMessage);
      return { complete: !failRemoval, grants: [] };
    },
    removeAppAction: (input: (typeof calls)[number]) => {
      calls.push(input);
      const result = failRemoval ? { ok: false, message: failMessage, failureReason } : { ok: true, message: null };
      return removalGate ? removalGate.then(() => result) : Promise.resolve(result);
    },
  },
});
const fullAccessCalls: unknown[] = [];
mock.module("./remove-full-access.ts", {
  namedExports: { removeFullAccess: async (token: unknown) => {
    fullAccessCalls.push(token);
    return true;
  } },
});
const { AppPage } = await import("./[grantId]/app-page.tsx");
const { RemovePackageAccess } = await import("./remove-access-confirmation.tsx");
const { FullAccessControls } = await import("./full-access-controls.tsx");
const { AppAccessList } = await import("./app-access-list.tsx");
const { groupGrantAccessByApp } = await import("./app-access.ts");
afterEach(() => {
  cleanup();
  calls = [];
  reviewCalls = [];
  endingCalls = [];
  failRemoval = false;
  failClient = undefined;
  failMessage = "No.";
  failureReason = undefined;
  removalGate = undefined;
  serverReview = undefined;
});
after(() => dom.window.close());

// Compare identity only: printing two page trees on a mismatch takes minutes.
const assertFocused = (expected: Element) =>
  assert.ok(document.activeElement === expected, `focus is on ${document.activeElement?.tagName}: ${document.activeElement?.textContent?.slice(0, 80)}`);

const keepData = (question: Element) => {
  const choice = question.querySelector('[data-ending-choice="keep"]');
  assert.ok(choice, "the question asks what happens to the data");
  assert.equal(question.querySelectorAll("input:checked").length, 0, "nothing is chosen for the person");
  fireEvent.click(choice);
};

const grant = (id: string) => ({
  source: { kind: "connector" as const, id: "gmail", connector_id: "gmail", connection_id: "mail" },
  kinds: ["messages"], in_force: true, first_issued_at: "2026-11-01T00:00:00Z", expires_at: null, stopped_at: null,
  stopped_reason: null, last_read_at: null, grant_ids: [id], active_grant_ids: [id], package_ids: [],
});
const registration = (clientId: string, returnHost: string) => ({
  client_id: clientId, client_name: "Claude", return_host: returnHost, return_host_from: "web_redirect" as const, returns_to_this_computer: false,
  domain_control_verified: false, reads_last_7_days: 0, sources: [grant(`${clientId}-grant`)],
});
const fourteen = Array.from({ length: 14 }, (_, index) => registration(`cli_${index}`, "claude.ai"));
const verifiedClaude = { ...registration("https://claude.ai/oauth/mcp-oauth-client-metadata", "claude.ai"), domain_control_verified: true };
const apps = groupGrantAccessByApp([...fourteen, registration("cli_elsewhere", "lookalike.example")]);
const group = apps.find((app) => app.clientIds.length === 14);
assert.ok(group);
const nextToVerified = groupGrantAccessByApp([...fourteen, verifiedClaude]).find((app) => app.clientIds.length === 14);
assert.ok(nextToVerified);

const QUESTION_RE = /^What happens to any data .+ already has\?$/;
const lineUnder = (question: HTMLElement, choice: "keep" | "delete") =>
  document.getElementById(question.querySelector(`[data-ending-choice="${choice}"]`)!.getAttribute("aria-describedby")!.split(" ")[0]!)?.textContent;
const answerReviewedRemoval = async (question: HTMLElement, label: string) => {
  await within(question).findByText(QUESTION_RE);
  keepData(question);
  fireEvent.click(within(question).getByRole("button", { name: label }));
};
const expectedEndings = (clientIds: readonly string[]) => clientIds.map(client_id => ({
  action: "disconnect_client", client_id, dispositions: { [`${client_id}-grant`]: "keep" },
}));

test("the app details distinguish an unavailable deletion status from no request", () => {
  const message = /Couldn’t read the deletion status/u;
  const view = render(React.createElement(AppPage, { app: group }));
  assert.equal(screen.queryAllByText(message).length, 0);
  view.rerender(React.createElement(AppPage, { app: group, deletionStatusUnavailable: true }));
  assert.equal(screen.getAllByText(message).length, 1);
  assert.ok(within(screen.getByText(message)).getByRole("button", { name: "Try again" }));
  assert.ok(screen.getByRole("heading", { name: group.name }));
  assert.ok(screen.getByRole("button", { name: "Remove all access" }));
});

test("Remove all access ends every connection of the joined row and no other app", async () => {
  render(React.createElement(AppPage, { app: group }));
  assert.ok(screen.getByText("Approvals"));
  fireEvent.click(screen.getByRole("button", { name: "Remove all access" }));
  const question = await screen.findByRole("alertdialog");
  assert.equal((within(question).getByRole("button", { name: "Remove all access" }) as HTMLButtonElement).disabled, true, "no answer, no removal");
  await answerReviewedRemoval(question, "Remove all access");
  await waitFor(() => assert.deepEqual(endingCalls, expectedEndings(fourteen.map((registration) => registration.client_id))));
  assert.deepEqual(reviewCalls, group.clientIds);
  assert.ok(!endingCalls.some(({ client_id }) => client_id === "cli_elsewhere"));
  assert.deepEqual(calls, []);
});

test("reviewed removal focuses the inline sentence and Escape restores its button", async () => {
  render(React.createElement(AppPage, { app: group }));
  const opener = screen.getByRole("button", { name: "Remove all access" });
  opener.focus();
  fireEvent.click(opener);
  const question = await screen.findByRole("alertdialog");
  await within(question).findByText(QUESTION_RE);
  const sentence = question.querySelector("p[tabindex='-1']");
  assert.ok(sentence);
  assert.equal(question.hasAttribute("aria-modal"), false);
  assertFocused(sentence);
  fireEvent.keyDown(sentence, { key: "Escape" });
  await waitFor(() => assertFocused(screen.getByRole("button", { name: "Remove all access" })));
  assert.equal(screen.queryByRole("alertdialog"), null);
  assert.deepEqual(endingCalls, []);
});

test("single-access confirmation focuses the sentence and Cancel restores its button", async () => {
  render(React.createElement(RemovePackageAccess, {
    action: () => { assert.fail("Cancel must not submit"); },
    app: "Reader", retention: [], packageId: "fixture-package",
    sentence: "Remove this permission?",
  }));
  const opener = screen.getByRole("button", { name: "Remove access" });
  opener.focus();
  fireEvent.click(opener);
  const question = screen.getByRole("alertdialog", { name: "Remove this permission?" });
  assert.equal(question.hasAttribute("aria-modal"), false);
  assertFocused(within(question).getByText("Remove this permission?"));
  fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
  await waitFor(() => assertFocused(screen.getByRole("button", { name: "Remove access" })));
  assert.equal(screen.queryByRole("alertdialog"), null);
});

test("a connection is removed on its own, and the others stay", async () => {
  render(React.createElement(AppPage, { app: group }));
  fireEvent.click(await screen.findByRole("button", { name: "Show all 14" }));
  assert.equal(screen.getAllByRole("button", { name: /More actions for Allowed/ }).length, 14, "each connection has its own remove control");
  fireEvent.click(screen.getAllByRole("button", { name: /More actions for Allowed/ })[3]!);
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Remove access: Allowed/ }));
  keepData(await screen.findByRole("alertdialog"));
  fireEvent.click(await screen.findByRole("button", { name: "Remove access" }));
  await waitFor(() => assert.equal(calls.length, 1));
  assert.deepEqual(calls[0]?.client_ids, ["cli_3"]);
});

test("full access and approval can be removed independently from the same app", async () => {
  const token = { id: "test-public-revoke-handle", createdAt: "2026-11-01T00:00:00Z", issuedClientId: "cli_0" };
  const fullAccess = React.createElement(FullAccessControls, { name: group.name, tokens: [token] });
  render(React.createElement(AppPage, { app: group, fullAccess }));
  const fullAccessGroup = screen.getByRole("heading", { name: "Full access" }).closest("section");
  assert.ok(fullAccessGroup);
  fireEvent.click(screen.getByRole("button", { name: "Remove approved access" }));
  const approvalQuestion = screen.getByRole("alertdialog");
  assert.match(approvalQuestion.textContent ?? "", /keeps its full access/);
  await within(approvalQuestion).findByText(QUESTION_RE);
  assert.equal(lineUnder(approvalQuestion, "delete"), "It must delete it within 30 days of getting your request. DataConnect can’t check that it did. It can read the same data again through its full access.");
  await answerReviewedRemoval(approvalQuestion, "Remove approved access");
  await waitFor(() => assert.deepEqual(endingCalls, expectedEndings(group.clientIds)));
  assert.deepEqual(fullAccessCalls, []);
  fireEvent.click(within(fullAccessGroup).getByRole("button", { name: "Remove" }));
  const fullQuestion = await screen.findByRole("dialog", { name: /Remove this full access/ });
  fireEvent.click(within(fullQuestion).getByRole("button", { name: "Remove full access" }));
  await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
  assert.deepEqual(fullAccessCalls, [token]);
  assert.deepEqual(endingCalls, expectedEndings(group.clientIds));
  assert.deepEqual(calls, []);
});

test("removing an approval stays explicit when full access could not be checked", async () => {
  render(React.createElement(AppPage, { app: group, fullAccessUnknown: true }));
  assert.match(screen.getByRole("alert").textContent ?? "", /Couldn’t check all full-access apps/);
  fireEvent.click(screen.getByRole("button", { name: "Remove approved access" }));
  const question = screen.getByRole("alertdialog");
  assert.match(question.textContent ?? "", /Any full access stays in place/);
  await within(question).findByText(QUESTION_RE);
  assert.equal(lineUnder(question, "delete"), "It must delete it within 30 days of getting your request. DataConnect can’t check that it did. It can read the same data again through any full access it has.");
  await answerReviewedRemoval(question, "Remove approved access");
  await waitFor(() => assert.deepEqual(endingCalls, expectedEndings(group.clientIds)));
  await screen.findByText(/The approval is no longer in place/);
  assert.doesNotMatch(document.body.textContent ?? "", /can’t read your data any more|To let it read again/);
});

test("the connections fold after three, and show all on request", async () => {
  render(React.createElement(AppPage, { app: group }));
  const shown = () => screen.queryAllByRole("button", { name: /More actions for Allowed/ }).length;
  assert.equal(shown(), 3);
  fireEvent.click(screen.getByRole("button", { name: "Show all 14" }));
  assert.equal(shown(), 14);
  fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
  assert.equal(shown(), 3);
});

// Sweep 1210 row 18: an app's page listed its data sources under "What it can read" and again, as one run-on line, under
// "1 connection", with "Never used" beside "It has not read anything yet." One line per approval, and the sources counted.
test("an approval is one line: when it was allowed, how many data sources, and when it last read; the sources are not listed again", async () => {
  const source = (id: string, connection: string, read: string | null) => ({ ...grant(id), source: { kind: "connector" as const, id: "gmail", connector_id: "gmail", connection_id: connection }, last_read_at: read });
  const wide = { ...registration("cli_wide", "claude.ai"), sources: [source("g1", "mail-a", "2026-11-14T00:00:00Z"), source("g2", "mail-b", null), source("g3", "mail-c", null)] };
  const narrow = { ...registration("cli_narrow", "claude.ai"), sources: [source("g4", "mail-d", null)] };
  const app = groupGrantAccessByApp([wide, narrow]).find((one) => one.clientIds.length === 2);
  assert.ok(app);
  render(React.createElement(AppPage, { app }));
  const text = document.body.textContent ?? "";
  assert.match(text, /Allowed [A-Z][a-z]{2}\s\d+,\s2026 · 3 data sources · last read /);
  assert.match(text, /Allowed [A-Z][a-z]{2}\s\d+,\s2026 · 1 data source(?! ·)/, "an approval that never read says nothing about reading");
  assert.doesNotMatch(text, /Never read|Never used|\d+ connections?/, "no connection count and no second claim about reading");
  assert.equal(text.match(/Gmail/g)?.length, 4, "each data source is named once, under What it can read");
});

// Sweep 12-14 row 41: the approval line said fewer data sources than "What it can read" lists
// (archived entries are listed but drop out of the connection's sourceKeys). The list is the one place that says it.
test("a single connection's approval line gives no count of its own beside the list under What it can read", async () => {
  const source = (id: string, connection: string) => ({ ...grant(id), source: { kind: "connector" as const, id: "gmail", connector_id: "gmail", connection_id: connection } });
  const wide = { ...registration("cli_local", "localhost"), returns_to_this_computer: true, sources: [source("g1", "mail-a"), source("g2", "mail-b"), source("g3", "mail-c")] };
  const app = groupGrantAccessByApp([wide])[0];
  assert.ok(app?.connections?.[0]);
  app.localSignIns = true;
  app.connections[0].sourceKeys = app.connections[0].sourceKeys.slice(0, 2);
  render(React.createElement(AppPage, { app }));
  const text = document.body.textContent ?? "";
  assert.match(text, /You approved this app on /);
  assert.equal(text.match(/Gmail/g)?.length, 3, "the three rows are listed");
  assert.doesNotMatch(text, /\d data sources/);
});

test("a group that returns to a verified address says so quietly, and Remove all access is not the first control", async () => {
  render(React.createElement(AppPage, { app: nextToVerified }));
  const text = document.body.textContent ?? "";
  assert.match(text, /When you approved it, it went back to claude\.ai\./);
  assert.doesNotMatch(text, /couldn’t confirm who runs this app|If you don’t recognize it/);
  assert.doesNotMatch(text, /Another app also calls itself/);
  const removeAll = screen.getByRole("button", { name: "Remove all access" });
  const firstConnection = screen.getAllByRole("button", { name: /More actions for Allowed/ })[0]!;
  assert.ok(firstConnection.compareDocumentPosition(removeAll) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
});

test("Codex loopback sign-ins stay unconfirmed, apart from other paths and verified Codex; one sign-in or all of them can be removed", async () => {
  const manifest = JSON.parse(readFileSync(new URL(
    "../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/codex/manifest.json",
    import.meta.url,
  ), "utf8")) as { connector_id: string; connector_key: string; source: { id: string }; streams: { name: string }[] };
  assert.equal(manifest.connector_key, "codex");
  assert.ok(manifest.streams.some((stream) => stream.name === "sessions"), "the shipped Codex manifest must declare sessions");
  const now = "2026-11-15T00:00:00Z";
  const verifiedId = "https://chatgpt.com/oauth/codex/vVziC_3bncGJ/client.json";
  const callback = "/callback/vVziC_3bncGJ";
  const localIds = Array.from({ length: 8 }, (_, i) => `cli_codex_${i}`);
  const grantRow = (clientId: string, redirectUri: string, name = "Codex") => ({
    grant_id: `grant-${clientId}`,
    client_id: clientId,
    status: "active",
    issued_at: "2026-11-01T00:00:00Z",
    expires_at: null,
    grant_json: { access_mode: "continuous", source: { kind: "connector", id: manifest.source.id }, streams: [{ name: "sessions" }] },
    storage_binding_json: { connector_id: manifest.connector_id },
    trust_signal_json: clientId === verifiedId ? { status: "domain_control_verified", subject: verifiedId } : null,
    metadata_json: { client_name: name, redirect_uris: [redirectUri] },
  });
  const grants = [
    ...localIds.map((id, i) => grantRow(id, `http://127.0.0.1:${43800 + i}${callback}?fixture=not-projected#discarded`)),
    grantRow(verifiedId, `http://127.0.0.1:44900${callback}`),
    grantRow("cli_other_path", "http://127.0.0.1:44901/callback/different"),
    grantRow("cli_other_name", `http://127.0.0.1:44902${callback}`, "Another app"),
    grantRow("cli_public", `https://other.example${callback}`),
  ];
  const projected = projectAppAccess(grants, [{
    grant_id: grants[0]!.grant_id,
    connector_instance_id: null,
    last_read_at: "2026-11-14T00:00:00Z",
    revoked_at: null,
    reads_last_7_days: 1,
  }], [], [], now);
  assert.equal(projected.find((one) => one.client_id === localIds[0])?.loopback_return_path, callback);
  const grouped = groupGrantAccessByApp(projected, Date.parse(now));
  const local = grouped.find((one) => one.clientIds.includes(localIds[0]!));
  assert.ok(local);
  assert.deepEqual(new Set(local.clientIds), new Set(localIds));
  assert.equal(local.verified, false);
  assert.equal(local.returnsToVerifiedOrigin, false);
  assert.equal(local.sharesName, false);
  assert.equal(local.presentationIdentity, undefined);
  assert.deepEqual(grouped.find((one) => one.verified)?.clientIds, [verifiedId]);
  for (const id of ["cli_other_path", "cli_other_name", "cli_public"]) {
    assert.deepEqual(grouped.find((one) => one.clientIds.includes(id))?.clientIds, [id]);
  }
  assert.equal(grouped.find((one) => one.clientIds.includes("cli_public"))?.sharesName, true);
  const { appRowData } = await import("./app-rows.tsx");
  const row = appRowData(local, { now: Date.parse(now), zone: 0 });
  assert.equal(row.title, "Codex");
  assert.equal(row.second, "8 connections · read yesterday · Codex");
  render(React.createElement(AppPage, { app: local }));
  assert.ok(screen.getByText("Approvals"));
  assert.match(document.body.textContent ?? "", /last used/);
  assert.doesNotMatch(document.body.textContent ?? "", /Never used|Last used|\d+ connections?/, "one line per approval, no second claim about reading");
  assert.doesNotMatch(document.body.textContent ?? "", /Another app also calls itself/);
  assert.equal(screen.queryByRole("button", { name: "Remove access" }), null, "the group has one action, under its list");
  assert.ok(screen.getByRole("button", { name: "Remove all access" }));
  fireEvent.click(screen.getByRole("button", { name: "Show all 8" }));
  assert.equal(screen.getAllByRole("button", { name: /More actions for Allowed/ }).length, 8);
  fireEvent.click(screen.getAllByRole("button", { name: /More actions for Allowed/ })[0]!);
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Remove access: Allowed/ }));
  keepData(await screen.findByRole("alertdialog"));
  fireEvent.click(await screen.findByRole("button", { name: "Remove access" }));
  await waitFor(() => assert.equal(calls.length, 1));
  assert.deepEqual(calls[0]?.client_ids, [local.connections?.[0]?.clientId]);
  assert.equal(screen.getAllByRole("button", { name: /More actions for Allowed/ }).length, 7);
  cleanup();
  // The same app is removed whole in one step: its own sign-ins, and no other app's.
  render(React.createElement(AppPage, { app: local }));
  fireEvent.click(screen.getByRole("button", { name: "Remove all access" }));
  await answerReviewedRemoval(await screen.findByRole("alertdialog"), "Remove all access");
  await waitFor(() => assert.deepEqual(endingCalls, expectedEndings(local.clientIds)));
  assert.deepEqual(new Set(endingCalls.map(({ client_id }) => client_id)), new Set(localIds));
});

test("a Codex registration that mixes a loopback and a public callback keeps the lookalike warning, in either order, and never joins the local group", () => {
  const now = "2026-11-15T00:00:00Z";
  const verifiedId = "https://chatgpt.com/oauth/codex/vVziC_3bncGJ/client.json";
  const callback = "/callback/vVziC_3bncGJ";
  const grant = (clientId: string, redirectUris: string[]) => ({
    grant_id: `grant-${clientId}`,
    client_id: clientId,
    status: "active",
    issued_at: "2026-11-01T00:00:00Z",
    expires_at: null,
    grant_json: { access_mode: "continuous", source: { kind: "connector", id: "codex" }, streams: [{ name: "sessions" }] },
    storage_binding_json: { connector_id: "codex" },
    trust_signal_json: clientId === verifiedId ? { status: "domain_control_verified", subject: verifiedId } : null,
    metadata_json: { client_name: "Codex", redirect_uris: redirectUris },
  });
  const loopback = `http://127.0.0.1:44800${callback}`;
  const web = `https://other.example${callback}`;
  const projected = projectAppAccess([
    grant("cli_local_a", [`http://127.0.0.1:43800${callback}`]),
    grant("cli_local_b", [`http://127.0.0.1:43801${callback}`]),
    grant("cli_mixed_loopback_first", [loopback, web]),
    grant("cli_mixed_web_first", [web, loopback]),
    grant(verifiedId, [`http://127.0.0.1:44900${callback}`]),
  ], [], [], [], now);
  for (const id of ["cli_mixed_loopback_first", "cli_mixed_web_first"]) {
    const registration = projected.find((one) => one.client_id === id);
    assert.equal(registration?.returns_to_this_computer, false, `${id}: not a local sign-in`);
    assert.equal(registration?.loopback_return_path, null, id);
  }
  const grouped = groupGrantAccessByApp(projected, Date.parse(now));
  const localGroup = grouped.find((one) => one.clientIds.includes("cli_local_a"));
  assert.deepEqual(new Set(localGroup?.clientIds), new Set(["cli_local_a", "cli_local_b"]));
  assert.equal(localGroup?.sharesName, false);
  for (const id of ["cli_mixed_loopback_first", "cli_mixed_web_first"]) {
    const app = grouped.find((one) => one.clientIds.includes(id));
    assert.ok(app, id);
    assert.equal(app.clientIds.length, 1, `${id}: alone`);
    assert.equal(app.verified, false, `${id}: nothing grants verification`);
    assert.equal(app.returnsToVerifiedOrigin, false, id);
    assert.equal(app.sharesName, true, `${id}: warned about beside the verified Codex`);
  }
  assert.deepEqual(grouped.find((one) => one.verified)?.clientIds, [verifiedId]);
  const list = render(React.createElement(AppAccessList, { apps: grouped, now: Date.parse(now), language: "en-US" }));
  assert.equal(list.getAllByText("Another app also calls itself Codex.").length, 2);
  assert.equal(list.getAllByText(/No address given/).length, 2);
  assert.doesNotMatch(list.container.textContent ?? "", /other\.example|not confirmed/);
});

test("mixed or ambiguous registrations are each their own row: no first-host collisions, no joining pure-public or local groups, no group removal", () => {
  const now = "2026-11-15T00:00:00Z";
  const grant = (clientId: string, redirectUris: string[]) => ({
    grant_id: `grant-${clientId}`,
    client_id: clientId,
    status: "active",
    issued_at: "2026-11-01T00:00:00Z",
    expires_at: null,
    grant_json: { access_mode: "continuous", source: { kind: "connector", id: "codex" }, streams: [{ name: "sessions" }] },
    storage_binding_json: { connector_id: "codex" },
    trust_signal_json: null,
    metadata_json: { client_name: "Codex", redirect_uris: redirectUris },
  });
  const local = (port: number, path: string) => `http://127.0.0.1:${port}${path}`;
  const projected = projectAppAccess([
    // Local-first mixed pair: same first host (127.0.0.1), distinct local paths and public hosts.
    grant("cli_lf_a", [local(40001, "/cb/a"), "https://a.example/cb/a"]),
    grant("cli_lf_b", [local(40002, "/cb/b"), "https://b.example/cb/b"]),
    // Public-first mixed pair, one of them at the same public host as a pure-public registration.
    grant("cli_pf_a", ["https://a.example/cb/a", local(40003, "/cb/a")]),
    grant("cli_pf_b", ["https://b.example/cb/b", local(40004, "/cb/b")]),
    grant("cli_pure_public_a1", ["https://a.example/cb/a"]),
    grant("cli_pure_public_a2", ["https://a.example/cb/other"]),
    // A pure qualified local group.
    grant("cli_local_1", [local(40005, "/cb/a")]),
    grant("cli_local_2", [local(40006, "/cb/a")]),
  ], [], [], [], now);
  const grouped = groupGrantAccessByApp(projected, Date.parse(now));
  const groupOf = (id: string) => grouped.find((one) => one.clientIds.includes(id));
  for (const id of ["cli_lf_a", "cli_lf_b", "cli_pf_a", "cli_pf_b"]) {
    assert.deepEqual(groupOf(id)?.clientIds, [id], `${id}: its own row, so no group removal and no collision`);
    assert.equal(groupOf(id)?.localSignIns, false, id);
    assert.equal(groupOf(id)?.place, "no address given", id);
  }
  assert.deepEqual(new Set(groupOf("cli_pure_public_a1")?.clientIds), new Set(["cli_pure_public_a1", "cli_pure_public_a2"]));
  assert.deepEqual(new Set(groupOf("cli_local_1")?.clientIds), new Set(["cli_local_1", "cli_local_2"]));
  assert.equal(groupOf("cli_local_1")?.localSignIns, true);
});

const firstClient = "https://reader.example/first";
const earlierClient = "https://reader.example/earlier";
const stoppedClient = "https://reader.example/stopped";
const firstGrant = "grt_primary";
const urlGrant = "grt_earlier_b";
const otherGrant = "grt_earlier_c";
const newGrant = "grt_earlier_a";
const peerGrant = "grt_peer";
const stoppedGrant = "grt_stopped";
const transitionNow = "2026-12-08T12:00:00Z";
const originalRead = "2026-12-05T10:00:00Z";
const latestRead = "2026-12-07T10:00:00Z";

const storedGrant = (clientId: string, id: string, day: string, status = "active", name = "Test Reader") => ({
  grant_id: id,
  client_id: clientId,
  status,
  issued_at: `2026-11-${day}T00:00:00Z`,
  expires_at: null,
  grant_json: {
    client: { client_display: { name } },
    access_mode: "continuous",
    source: { kind: "connector", id: "test-mail" },
    streams: [{ name: "messages" }],
  },
  storage_binding_json: { connector_id: "test-mail" },
  trust_signal_json: { status: "domain_control_verified", subject: clientId },
  metadata_json: { redirect_uris: ["https://reader.example/callback"] },
});
const currentGrant = storedGrant(firstClient, firstGrant, "20");
const firstEarlierGrant = storedGrant(earlierClient, urlGrant, "12");
const secondEarlierGrant = storedGrant(earlierClient, otherGrant, "12");
const inactiveGrant = storedGrant(stoppedClient, stoppedGrant, "10", "revoked");
const originalGrants = [firstEarlierGrant, secondEarlierGrant];
const peer = storedGrant("https://reader.example/peer", peerGrant, "11");

const readEvent = (id: string, at: string) => ({
  grant_id: id, connector_instance_id: null, last_read_at: at, revoked_at: null, reads_last_7_days: 1,
});
function detail(grants = originalGrants, earlierRead = originalRead, otherReads: readonly ReturnType<typeof readEvent>[] = [], current = currentGrant) {
  const events = [readEvent(firstGrant, "2026-12-06T10:00:00Z"), ...otherReads];
  if (grants[0]) events.push(readEvent(grants[0].grant_id, earlierRead));
  const data = projectAppAccess([current, inactiveGrant, ...grants], events, [], [], transitionNow);
  const now = Date.parse(transitionNow);
  const apps = groupGrantAccessByApp(data, now);
  const app = apps.find((candidate) => candidate.grantIds.includes(firstGrant));
  assert.ok(app);
  return React.createElement(AppPage, { app, connectionRows: projectAppConnections(app, apps, { zone: 0, language: "en-US", now }) });
}

const questionName = "Remove this earlier access?";
const openerName = /^Remove access: Connected earlier/;
const removeName = "Remove access";
const connectionName = /Nov[ \u00a0]12.*last used/;
function openConfirmation() {
  const row = screen.getByRole("link", { name: connectionName }).parentElement;
  assert.ok(row);
  fireEvent.click(within(row).getByRole("button", { name: openerName }));
  const question = screen.getByRole("alertdialog", { name: questionName });
  keepData(question);
  return question;
}

test("earlier removal says when a different approval still lets the app read", () => {
  render(detail());
  const question = openConfirmation();
  assert.match(question.textContent ?? "", /It can no longer read .+ through this access\. Test Reader keeps its other access\./);
  assert.doesNotMatch(question.textContent ?? "", /can’t read anything new/);
});

const earlierCall = { client_ids: [earlierClient], shown_grant_ids: [urlGrant, otherGrant], pdpp_disposition: "keep" };

type RemovalStatus = "pending" | "removing" | "failed" | "succeeded";
const defaultStatuses = ["pending", "failed", "succeeded"] as const;
const transitions: readonly {
  name: string;
  grants: ReturnType<typeof storedGrant>[];
  before?: ReturnType<typeof storedGrant>[];
  lastRead?: string;
  otherReads?: ReturnType<typeof readEvent>[];
  href: string | null;
  active: boolean;
  actionAfterSuccess: boolean;
  statuses?: readonly RemovalStatus[];
}[] = [
  { name: "a new grant becomes the link", grants: [...originalGrants, storedGrant(earlierClient, newGrant, "12")], href: newGrant, active: true, actionAfterSuccess: true, statuses: [...defaultStatuses, "removing"] },
  { name: "the earlier registration becomes primary", grants: originalGrants, lastRead: latestRead, href: urlGrant, active: true, actionAfterSuccess: false },
  { name: "all of the earlier registration’s grants are removed", grants: [], href: null, active: false, actionAfterSuccess: false },
  { name: "the grant used in the link is removed", grants: [secondEarlierGrant], href: otherGrant, active: true, actionAfterSuccess: false },
  {
    name: "the earlier registration is renamed by a new grant",
    grants: [...originalGrants, storedGrant(earlierClient, newGrant, "25", "active", "Renamed Reader")],
    href: newGrant,
    active: true,
    actionAfterSuccess: false,
    statuses: ["pending", "failed"],
  },
  {
    name: "the revoked registration stays in the projection and another becomes primary",
    before: [...originalGrants, peer],
    grants: [...originalGrants.map((grant) => ({ ...grant, status: "revoked" })), peer],
    otherReads: [readEvent(peerGrant, latestRead)],
    href: urlGrant,
    active: false,
    actionAfterSuccess: false,
  },
];

for (const transition of transitions) {
  for (const status of transition.statuses ?? defaultStatuses) {
    test(`earlier removal ${status} when ${transition.name}`, async () => {
      const held = status === "removing" ? Promise.withResolvers<void>() : undefined;
      const expectsFailure = status === "failed" || status === "removing";
      failRemoval = expectsFailure;
      removalGate = held?.promise;
      const view = render(detail(transition.before));
      assert.equal(screen.getByRole("link", { name: connectionName }).getAttribute("href"), `/apps/${urlGrant}`);
      assert.ok(screen.getByRole("link", { name: /Nov[ \u00a0]10.*never used/ }));
      if (transition.before) {
        assert.equal(screen.getByRole("link", { name: /Nov[ \u00a0]11.*never used/ }).getAttribute("href"), `/apps/${peerGrant}`);
      }
      const confirmation = openConfirmation();
      if (status !== "pending") {
        fireEvent.click(within(confirmation).getByRole("button", { name: removeName }));
        if (status === "failed") await screen.findByText("Access could not be removed.");
        if (status === "succeeded") await waitFor(() => {
          assert.ok(!screen.queryByRole("alertdialog", { name: questionName }));
          assert.equal(screen.queryAllByRole("button", { name: openerName }).length, Number(Boolean(transition.before)));
        });
        assert.deepEqual(calls, [earlierCall]);
        assert.ok(screen.getByRole("link", { name: connectionName }));
        assert.ok(screen.getByRole("link", { name: /Nov[ \u00a0]10.*never used/ }));
      }

      view.rerender(detail([...transition.grants], transition.lastRead, transition.otherReads));
      if (transition.before) assert.ok(!screen.queryByRole("link", { name: /Nov[ \u00a0]11/ }));
      if (status !== "succeeded") {
        const updated = screen.getByRole("alertdialog", { name: questionName });
        assert.equal(
          (within(updated).getByRole("button", { name: removeName }) as HTMLButtonElement).disabled,
          status === "removing" || !transition.active,
        );
        assert.ok(within(updated).getByRole("button", { name: "Cancel" }));
        assert.equal(Boolean(within(updated).queryByText(/ can’t read your data through it any more\.$/)), !transition.active);
      } else {
        assert.equal(screen.queryByRole("alertdialog", { name: questionName }), null);
        assert.equal(screen.queryAllByRole("button", { name: openerName }).length, Number(transition.actionAfterSuccess));
      }

      const link = screen.queryByRole("link", { name: connectionName });
      if (transition.href) assert.equal(link?.getAttribute("href"), `/apps/${transition.href}`);
      else {
        assert.equal(link, null);
        assert.equal(Boolean(screen.queryByText(connectionName)), status !== "succeeded");
      }

      if (held) {
        assert.equal(screen.queryByText("Access could not be removed."), null);
        held.resolve();
        await screen.findByText("Access could not be removed.");
        assert.ok(screen.getByRole("alertdialog", { name: questionName }));
      }
      if (expectsFailure) {
        assert.ok(screen.getByText("Access could not be removed."));
        if (transition.active) {
          assert.equal(screen.getByRole("link", { name: "What went wrong" }).getAttribute("href"), `/apps/${transition.href}/technical`);
          const retry = screen.getByRole("button", { name: "Try again" });
          failRemoval = false;
          fireEvent.click(retry);
          await waitFor(() => assert.ok(!screen.queryByText("Access could not be removed.")));
          assert.deepEqual(calls, [earlierCall, earlierCall]);
          assert.equal(screen.queryByRole("button", { name: openerName }), null);
        } else {
          assert.equal(screen.queryByRole("button", { name: "Try again" }), null);
          assert.equal(screen.queryByRole("link", { name: "What went wrong" }), null);
        }
      } else {
        assert.equal(screen.queryByText("Access could not be removed."), null);
      }
    });
  }
}

test("a new grant on the same details link brings back Remove access", async () => {
  const view = render(detail());
  const confirmation = openConfirmation();
  fireEvent.click(within(confirmation).getByRole("button", { name: removeName }));
  await waitFor(() => assert.ok(!screen.queryByRole("button", { name: openerName })));

  view.rerender(detail([...originalGrants, storedGrant(earlierClient, "grt_earlier_d", "12")]));
  assert.equal(screen.getByRole("link", { name: connectionName }).getAttribute("href"), `/apps/${urlGrant}`);
  assert.ok(screen.getByRole("button", { name: openerName }));
});

async function failRemovalOf(message: string, reason?: "changed" | "unknown") {
  failRemoval = true;
  failMessage = message;
  failureReason = reason;
  render(React.createElement(AppPage, { app: group }));
  fireEvent.click(screen.getByRole("button", { name: "Remove all access" }));
  const question = await screen.findByRole("alertdialog");
  await answerReviewedRemoval(question, "Remove all access");
  await waitFor(() => assert.ok(reviewCalls.length > group.clientIds.length));
  await within(question).findByText(QUESTION_RE);
  assert.equal((within(question).getByRole("button", { name: "Remove all access" }) as HTMLButtonElement).disabled, true, "a new answer is required for the refreshed review");
  assert.deepEqual(endingCalls, expectedEndings(group.clientIds.slice(0, 1)));
  return question;
}

test("a failed removal hides raw failure text and can be retried after fresh choices", async () => {
  const question = await failRemovalOf("fixture failure: internal request detail");
  assert.ok(within(question).getByText("Access could not be removed completely. Check the list again."));
  assert.equal(screen.queryByText(/fixture failure|internal request detail/), null, "no raw error text");
  failRemoval = false;
  await answerReviewedRemoval(question, "Remove all access");
  await waitFor(() => assert.ok(!screen.queryByRole("alertdialog")));
  assert.deepEqual(endingCalls, [...expectedEndings(group.clientIds.slice(0, 1)), ...expectedEndings(group.clientIds)]);
});

test("a permission that arrived asks the owner to review the access still in place", async () => {
  const question = await failRemovalOf("Some access could not be removed. Try again.", "changed");
  assert.ok(within(question).getByText("New access was given while you were deciding. Check the list again."));
  assert.equal(within(question).queryByText("Access could not be removed completely. Check the list again."), null);
});

test("failure text alone does not count as a new permission", async () => {
  const question = await failRemovalOf("Some access could not be removed. Try again.", "unknown");
  assert.ok(within(question).getByText("Access could not be removed completely. Check the list again."));
  assert.equal(within(question).queryByText("New access was given while you were deciding. Check the list again."), null);
});

test("an earlier connection with a new permission ends nothing and asks the answer again", async () => {
  failRemoval = true;
  failureReason = "changed";
  render(detail());
  const confirmation = openConfirmation();
  await React.act(async () => { fireEvent.click(within(confirmation).getByRole("button", { name: removeName })); });
  assert.ok(screen.getByText("Access could not be removed."));
  assert.ok(screen.getByText("New access was given while you were deciding. Check the list again."));
  assert.deepEqual(calls, [earlierCall]);
  const question = screen.getByRole("alertdialog", { name: questionName });
  assert.equal(question.querySelectorAll("input:checked").length, 0, "the old answer is not applied to the new list");
  failRemoval = false;
  await React.act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); });
  assert.deepEqual(calls, [earlierCall], "a second try asks the question and sends nothing by itself");
  const again = screen.getByRole("alertdialog", { name: questionName });
  keepData(again);
  await React.act(async () => { fireEvent.click(within(again).getByRole("button", { name: removeName })); });
  assert.deepEqual(calls, [earlierCall, earlierCall]);
});

// The seven conditions the specification sets for removing access. The conformance tests read the server's answer;
// these read the page. The server's answer is written by the same shared words the server uses.
const { approvalEndingTerms, approvalRetention } = await import("@pdpp/display");
const serverGrant = (id: string, source: string, over: Record<string, unknown> = {}) => {
  const { limit = null, ...rest } = over as { limit?: { max_duration: string; on_expiry: "delete" } | null };
  const terms = approvalEndingTerms("Claude", [approvalRetention("Claude", limit)], limit);
  return {
    grant_id: id, source_id: source, issued_at: "2026-11-01T00:00:00Z", access_mode: "continuous", read_state: "active", ended_at: null,
    effect: "end", disposition_required: true, stage: "offered",
    options: { keep: { statements: terms.keep, retention_limit: limit }, delete: { statements: terms.delete } }, ...rest,
  };
};
const endedGrant = (id: string, source: string, over: Record<string, unknown> = {}) =>
  serverGrant(id, source, { read_state: "revoked", ended_at: "2026-11-05T00:00:00Z", effect: "record", ...over });
const [oneApp] = groupGrantAccessByApp([{ ...registration("cli_one", "claude.ai"), domain_control_verified: true }]);
assert.ok(oneApp);
const stoppedApp = { ...oneApp, state: "stopped" as const, stoppedAt: "2026-11-05T00:00:00Z", stoppedReason: "removed" as const };
const submitOf = (question: HTMLElement) => question.querySelector<HTMLButtonElement>("[data-ending-submit]")!;
const pick = (question: HTMLElement, choice: "keep" | "delete") => fireEvent.click(question.querySelector(`[data-ending-choice="${choice}"]`)!);
const openTerms = (question: HTMLElement) => [...question.querySelectorAll<HTMLElement>("[data-ending-terms]")];
const askToRemove = async (app: typeof oneApp, name = "Remove access") => {
  render(React.createElement(AppPage, { app }));
  fireEvent.click(screen.getByRole("button", { name }));
  const question = await screen.findByRole("alertdialog");
  await within(question).findByText(QUESTION_RE);
  return question;
};

test("condition 1: the full terms of the picked answer are open before the button works", async () => {
  serverReview = () => [serverGrant("a", "gmail")];
  const question = await askToRemove(oneApp);
  assert.equal(question.querySelectorAll("input:checked").length, 0, "neither answer is chosen for the person");
  assert.equal(openTerms(question).length, 0);
  assert.equal(submitOf(question).disabled, true);
  for (const choice of ["keep", "delete"] as const) {
    pick(question, choice);
    assert.deepEqual(openTerms(question).map((terms) => terms.dataset.endingTerms), [choice], "only the picked answer's terms");
    for (const statement of serverGrant("a", "gmail").options[choice].statements) assert.ok(within(openTerms(question)[0]!).getByText(statement));
    assert.equal(openTerms(question)[0]!.closest("details, [hidden]"), null, "not behind a link");
    assert.equal(submitOf(question).disabled, false);
  }
});

test("condition 2: what ends, and apart from it what already ended, is listed before the button", async () => {
  serverReview = (id) => id === "cli_0" ? [serverGrant("a", "gmail"), endedGrant("b", "notes")] : [];
  const question = await askToRemove(group, "Remove all access");
  const ends = within(question).getByRole("region", { name: "It will no longer read:" });
  const ended = within(question).getByRole("region", { name: "Access that already ended" });
  assert.match(ends.textContent ?? "", /Gmail · allowed/);
  assert.doesNotMatch(ends.textContent ?? "", /Removed|Notes/i);
  assert.match(ended.textContent ?? "", /Notes · allowed .+ · Removed/);
  for (const list of [ends, ended]) {
    for (const after of [question.querySelector("input")!, submitOf(question)]) {
      assert.ok(list.compareDocumentPosition(after) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    }
  }
});

/** Each of these stands on the page before the button that ends the access. */
const beforeTheButton = (question: HTMLElement, parts: readonly string[]) => {
  const before = [...question.querySelectorAll("p, label, legend")]
    .filter((node) => node.compareDocumentPosition(submitOf(question)) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING)
    .map((node) => node.textContent ?? "").join("\n").replaceAll("\u00a0", " ");
  for (const part of parts) assert.ok(before.includes(part), `"${part}" is before the button`);
};

test("condition 2: every approval of a source is named on its one line, before the button", async () => {
  const onDay = (id: string, at: string, limit: typeof THIRTY_DAYS | null = null) => serverGrant(id, "gmail", { issued_at: at, limit });
  serverReview = () => [onDay("c", "2026-12-09T12:00:00Z"), onDay("a", "2026-11-01T12:00:00Z", THIRTY_DAYS), onDay("b", "2026-11-12T12:00:00Z")];
  const three = await askToRemove(oneApp);
  assert.equal(within(three).getAllByText(/^Gmail/).length, 1, "one line for one source");
  beforeTheButton(three, ["Gmail · allowed Nov 1, 2026, Nov 12, 2026 and Dec 9, 2026"]);
  assert.equal(three.querySelector("details, [hidden]"), null, "no part of it is folded away");
  const limits = timeLines(three, "keep").map((line) => line.replaceAll("\u00a0", " "));
  assert.equal(limits.length, 2);
  assert.ok(limits.some((line) => line.startsWith("Gmail · allowed Nov 1, 2026: Claude promises to delete")));
  const none = limits.find((line) => line.includes("Claude states no limit")) ?? "";
  for (const day of ["Nov 12, 2026", "Dec 9, 2026"]) assert.ok(none.includes(`Gmail · allowed ${day}`), `the limit of ${day} says whose it is`);
  cleanup();

  serverReview = () => [onDay("a", "2026-11-12T12:00:00Z"), onDay("b", "2026-11-12T15:00:00Z")];
  beforeTheButton(await askToRemove(oneApp), ["Gmail · allowed 2 on Nov 12, 2026"]);
});

test("condition 2: the question about one source names every approval it ends", async () => {
  const row = grant("cli_many-grant");
  const [app] = groupGrantAccessByApp([{ ...registration("cli_many", "claude.ai"), sources: [{
    ...row, active_approvals: ["2026-11-01", "2026-11-12", "2026-12-09"].map((day) => ({ id: day, issued_at: `${day}T12:00:00Z` })),
  }] }]);
  assert.ok(app);
  render(React.createElement(AppPage, { app }));
  fireEvent.click(screen.getByRole("button", { name: "More actions for Gmail" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Remove access to Gmail/ }));
  beforeTheButton(await screen.findByRole("alertdialog"), ["Allowed Nov 1, 2026, Nov 12, 2026 and Dec 9, 2026."]);
});

test("condition 2: one approval of several sources is one approval, though the server writes each source at its own moment", async () => {
  const covers = (kind: string, approvals: readonly (readonly [string, string])[]) => {
    const row = grant(`cli_first-${kind}`);
    return { ...row, source: { ...row.source, id: kind, connector_id: kind, connection_id: kind }, active_approvals: approvals.map(([id, issued_at]) => ({ id, issued_at })) };
  };
  const app = (gmail: readonly (readonly [string, string])[]) => {
    const joined = groupGrantAccessByApp([
      { ...registration("cli_first", "claude.ai"), sources: [
        covers("gmail", gmail), covers("notes", [["package", "2026-12-20T12:00:01Z"]]), covers("github", [["package", "2026-12-20T12:00:02Z"]]),
      ] },
      registration("cli_second", "claude.ai"),
    ]).find((one) => one.clientIds.length === 2);
    assert.ok(joined);
    return joined;
  };
  const ask = async (approvals: Parameters<typeof app>[0]) => {
    render(React.createElement(AppPage, { app: app(approvals) }));
    fireEvent.click(screen.getAllByRole("button", { name: /^More actions for .*Dec.20/ })[0]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Remove access: / }));
    return await screen.findByRole("alertdialog");
  };
  const one = await ask([["package", "2026-12-20T12:00:00Z"]]);
  assert.doesNotMatch(one.textContent ?? "", /Allowed/, "the title already names its one day");
  cleanup();

  const two = await ask([["package", "2026-12-20T12:00:00Z"], ["older", "2026-11-12T12:00:00Z"]]);
  beforeTheButton(two, ["Allowed Nov 12, 2026 and Dec 20, 2026."]);
});

test("the question about one source takes the focus, and Escape closes it and returns to its menu", async () => {
  render(React.createElement(AppPage, { app: oneApp }));
  const menu = screen.getByRole("button", { name: "More actions for Gmail" });
  menu.focus();
  fireEvent.click(menu);
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Remove access to Gmail/ }));
  const question = await screen.findByRole("alertdialog");
  await waitFor(() => assert.equal(screen.queryByRole("menu"), null));
  await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  const title = within(question).getByText("Remove Claude’s access to Gmail?").closest("p")!;
  assertFocused(title);
  fireEvent.keyDown(title, { key: "Escape" });
  await waitFor(() => assertFocused(screen.getByRole("button", { name: "More actions for Gmail" })));
  assert.equal(screen.queryByRole("alertdialog"), null);
  assert.deepEqual(calls, []);
});

test("the question about one source says what the app can still read only when it keeps other sources", async () => {
  for (const [kinds, whatStays] of [[["gmail", "github"], " It can still read and keep what its other access covers."], [["gmail"], ""]] as const) {
    const [app] = groupGrantAccessByApp([{ ...registration("cli_two", "claude.ai"), sources: kinds.map((kind) => {
      const row = grant(`cli_two-${kind}`);
      return { ...row, source: { ...row.source, id: kind, connector_id: kind, connection_id: kind } };
    }) }]);
    assert.ok(app);
    assert.equal(app.sourceAccess.length, kinds.length);
    render(React.createElement(AppPage, { app }));
    fireEvent.click(screen.getByRole("button", { name: "More actions for Gmail" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Remove access to Gmail/ }));
    assert.equal(lineUnder(await screen.findByRole("alertdialog"), "delete"), `It must delete it within 30 days of getting your request. DataConnect can’t check that it did.${whatStays}`);
    cleanup();
  }
});

test("the place where the terms open is on the page before an answer is picked, so a screen reader reads them", async () => {
  serverReview = () => [serverGrant("a", "gmail")];
  const question = await askToRemove(oneApp);
  const places = [...question.querySelectorAll('[aria-live="polite"]')];
  assert.deepEqual(places.map((place) => place.textContent), ["", ""]);
  pick(question, "delete");
  assert.ok(places[1]!.contains(openTerms(question)[0]!), "the terms open in the place that was already there");
});

test("condition 3: keeping says what the app may still do, and its terms say the time limit or that there is none", async () => {
  for (const [limit, words] of [[null, /no limit|no time limit/i], [{ max_duration: "P30D", on_expiry: "delete" as const }, /30 days/]] as const) {
    serverReview = () => [serverGrant("a", "gmail", { limit })];
    const question = await askToRemove(oneApp);
    assert.equal(lineUnder(question, "keep"), "It can’t read anything new. It may keep what it has and use it only for what you allowed.");
    pick(question, "keep");
    assert.match(openTerms(question)[0]!.textContent ?? "", words);
    cleanup();
  }
});

const THIRTY_DAYS = { max_duration: "P30D", on_expiry: "delete" as const };
const termLines = (question: HTMLElement) => [...openTerms(question)[0]!.querySelectorAll("p")].map((line) => line.textContent ?? "");
/** The sentences about time: how long it keeps data, and what it may do when the server never answers again. */
const timeLines = (question: HTMLElement, choice: "keep" | "delete") => {
  pick(question, choice);
  return termLines(question).filter((line) => /limit for keeping|promises to delete|never answers again/.test(line));
};
const keepLine = (limit: typeof THIRTY_DAYS | null) => approvalRetention("Claude", limit);
const outageLine = (limit: typeof THIRTY_DAYS | null) =>
  approvalEndingTerms("Claude", [], limit).delete.find((line) => /never answers again/.test(line))!;

test("condition 3: approvals with different time limits say which limit is whose; equal limits are said once", async () => {
  serverReview = () => [serverGrant("a", "gmail", { limit: THIRTY_DAYS }), serverGrant("b", "notes")];
  const different = await askToRemove(oneApp);
  assert.deepEqual(timeLines(different, "keep"), [`Gmail: ${keepLine(THIRTY_DAYS)}`, `Notes: ${keepLine(null)}`]);
  assert.equal(termLines(different).filter((line) => /only for the approved purpose/.test(line)).length, 1, "what is the same for both is said once");
  assert.deepEqual(timeLines(different, "delete"), [`Gmail: ${outageLine(THIRTY_DAYS)}`, `Notes: ${outageLine(null)}`]);
  cleanup();

  serverReview = () => [serverGrant("a", "gmail", { limit: THIRTY_DAYS }), serverGrant("b", "notes", { limit: THIRTY_DAYS })];
  const equal = await askToRemove(oneApp);
  assert.deepEqual(timeLines(equal, "keep"), [keepLine(THIRTY_DAYS)]);
  assert.deepEqual(timeLines(equal, "delete"), [outageLine(THIRTY_DAYS)]);
  cleanup();

  // The source alone does not tell these two apart, so the day does.
  serverReview = () => [serverGrant("a", "gmail", { issued_at: "2026-11-01T12:00:00Z", limit: THIRTY_DAYS }), serverGrant("b", "gmail", { issued_at: "2026-11-03T12:00:00Z" })];
  const sameSource = timeLines(await askToRemove(oneApp), "keep").map((line) => line.replaceAll("\u00a0", " "));
  assert.match(sameSource[0]!, /^Gmail · allowed Nov 1, 2026: Claude promises to delete/);
  assert.match(sameSource[1]!, /^Gmail · allowed Nov 3, 2026: Claude states no limit/);
});

test("condition 3: the question about one source or one approval keeps every limit, also when two sign-ins read the same source", async () => {
  const signIn = (id: string, day: string, limit: typeof THIRTY_DAYS | null) => {
    const row = grant(`${id}-grant`);
    const issued_at = `2026-11-${day}T00:00:00Z`;
    return { ...registration(id, "claude.ai"), sources: [{
      ...row, first_issued_at: issued_at,
      active_approvals: [{ id: `${id}-approval`, issued_at, ...(limit && { retention_limits: [limit] }) }],
    }] };
  };
  const app = groupGrantAccessByApp([signIn("cli_a", "01", THIRTY_DAYS), signIn("cli_b", "03", null)]).find((one) => one.clientIds.length === 2);
  assert.ok(app);
  assert.equal(app.sourceAccess.length, 1);
  render(React.createElement(AppPage, { app }));
  fireEvent.click(screen.getByRole("button", { name: "More actions for Gmail" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Remove access to Gmail/ }));
  const both = timeLines(await screen.findByRole("alertdialog"), "keep");
  assert.equal(both.length, 2);
  assert.match(both[0]!, /^Gmail · allowed .+: Claude promises to delete its copy after 30 days/);
  assert.match(both[1]!, /^Gmail · allowed .+: Claude states no limit/);
  cleanup();

  render(React.createElement(AppPage, { app }));
  for (const [index, limit] of [THIRTY_DAYS, null].entries()) {
    fireEvent.click(screen.getAllByRole("button", { name: /^More actions for Allowed/ })[index]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Remove access: Allowed/ }));
    const question = await screen.findByRole("alertdialog");
    assert.deepEqual(timeLines(question, "keep"), [keepLine(limit)], "only the limit of the approval that ends");
    fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
  }
});

test("condition 4: deleting says the 30 days and what DataConnect can’t check, and its terms say the rest", async () => {
  serverReview = () => [serverGrant("a", "gmail")];
  const question = await askToRemove(oneApp);
  assert.equal(lineUnder(question, "delete"), "It must delete it within 30 days of getting your request. DataConnect can’t check that it did.");
  pick(question, "delete");
  const terms = openTerms(question)[0]!.textContent ?? "";
  for (const part of [
    /covers all data Claude received/, /Some copies may remain/, /must stop using the data as soon as it can/,
    /only when it gets an answer from this server/, /tries at least once a day, but a try is not a received request/,
    /no maximum delay/, /If this server never answers again/, /Apps that follow the PDPP rules must do this\. It is not proof that the data is gone\./,
  ]) assert.match(terms, part);
});

test("condition 5: with narrower access in its place, both answers say they cover what it leaves out, before the button", async () => {
  serverReview = () => [serverGrant("now", "gmail"), endedGrant("before", "gmail")];
  render(React.createElement(AppPage, { app: oneApp, endings: [{ at: "2026-11-05T00:00:00Z", cause: "owner", deletionAsked: false }] }));
  fireEvent.click(screen.getByRole("button", { name: "Choose what happens to it" }));
  const question = await screen.findByRole("alertdialog");
  await within(question).findByText(QUESTION_RE);
  assert.equal(submitOf(question).disabled, true);
  assert.equal(lineUnder(question, "keep"), "It may keep what it has, also data its current access leaves out, and use it only for what you allowed.");
  assert.equal(lineUnder(question, "delete"), "It must delete it, also data its current access leaves out, within 30 days of getting your request. DataConnect can’t check that it did. It can still read and keep what its current access covers.");
  assert.doesNotMatch(question.textContent ?? "", /can’t read anything new|It will no longer read:/, "its current access stays");
  pick(question, "keep");
  assert.match(openTerms(question)[0]!.textContent ?? "", /This covers everything it received under this access, also data that any other access leaves out\./);
  pick(question, "delete");
  fireEvent.click(submitOf(question));
  await waitFor(() => assert.deepEqual(endingCalls, [{ action: "revoke", grant_ids: ["before"], dispositions: { before: "delete" } }]));
});

test("removing this page's access says that the app's other registration still reads, and keeps that one on the page", async () => {
  const view = render(detail());
  fireEvent.click(screen.getByRole("button", { name: "Remove access" }));
  const question = await screen.findByRole("alertdialog", { name: "Remove this access? Test Reader keeps its other access." });
  await within(question).findByText(QUESTION_RE);
  assert.equal(lineUnder(question, "keep"), "It may keep what it has, also data its other access leaves out, and use it only for what you allowed.");
  assert.equal(lineUnder(question, "delete"), "It must delete it, also data its other access leaves out, within 30 days of getting your request. DataConnect can’t check that it did. It can still read and keep what its other access covers.");
  assert.doesNotMatch(question.textContent ?? "", /can’t read anything new/);
  await answerReviewedRemoval(question, "Remove access");
  await waitFor(() => assert.deepEqual(endingCalls, expectedEndings([firstClient])));
  const saysWhatStays = () => {
    const text = document.body.textContent ?? "";
    assert.match(text, /Test Reader can’t read your data through this access any more\..* Test Reader keeps its other access\./);
    assert.doesNotMatch(text, /can’t read your data any more|can’t read anything new|To let it read again/);
    assert.ok(view.container.querySelector(`a[href="/apps/${urlGrant}"]`), "the registration that still reads is listed");
  };
  await waitFor(saysWhatStays);
  assert.match(document.body.textContent ?? "", /You ended this access/);
  view.rerender(detail(originalGrants, originalRead, [], { ...currentGrant, status: "revoked" }));
  saysWhatStays();
});

test("an answer given on an old page ends nothing that was approved since", async () => {
  serverReview = () => [serverGrant("now", "gmail"), endedGrant("before", "gmail")];
  render(React.createElement(AppPage, { app: stoppedApp, endings: [{ at: stoppedApp.stoppedAt, cause: "owner", deletionAsked: false }] }));
  fireEvent.click(screen.getByRole("button", { name: "Choose what happens to it" }));
  const question = await screen.findByRole("alertdialog");
  await within(question).findByText(QUESTION_RE);
  assert.equal(lineUnder(question, "keep"), "It may keep what it has, also data its current access leaves out, and use it only for what you allowed.");
  assert.doesNotMatch(question.textContent ?? "", /can’t read anything new|It will no longer read:/);
  await answerReviewedRemoval(question, "Save answer");
  await waitFor(() => assert.deepEqual(endingCalls, [{ action: "revoke", grant_ids: ["before"], dispositions: { before: "keep" } }]));
});

test("a sign-in approved while all access was being removed is shown as soon as the page has it", async () => {
  const view = render(React.createElement(AppPage, { app: group }));
  fireEvent.click(screen.getByRole("button", { name: "Remove all access" }));
  await answerReviewedRemoval(await screen.findByRole("alertdialog"), "Remove all access");
  await screen.findByText(/^Claude can’t read your data any more\./);
  const [arrived] = groupGrantAccessByApp([registration("cli_new", "claude.ai")]);
  assert.ok(arrived);
  view.rerender(React.createElement(AppPage, { app: arrived }));
  assert.ok(screen.getByText(/^Can read your data/));
  assert.ok(screen.getByRole("button", { name: "Remove access" }));
  assert.doesNotMatch(document.body.textContent ?? "", /can’t read your data/);
});

test("when the second of two sign-ins on this computer fails, the message stays after the page has only that one", async () => {
  const signIns = ["cli_first", "cli_second"].map((id) => ({
    ...registration(id, "127.0.0.1"), returns_to_this_computer: true, loopback_return_path: "/callback",
  }));
  const [both] = groupGrantAccessByApp(signIns);
  const [left] = groupGrantAccessByApp(signIns.slice(1));
  assert.deepEqual(both?.clientIds, ["cli_first", "cli_second"]);
  assert.ok(both && left);
  failClient = "cli_second";
  const view = render(React.createElement(AppPage, { app: both }));
  fireEvent.click(screen.getByRole("button", { name: "Remove all access" }));
  await answerReviewedRemoval(await screen.findByRole("alertdialog"), "Remove all access");
  const message = "Access could not be removed completely. Check the list again.";
  await screen.findByText(message);
  view.rerender(React.createElement(AppPage, { app: left }));
  assert.ok(within(screen.getByRole("alertdialog")).getByText(message));
});

test("condition 6: after removal the page says what is true now: the request's latest stage, or that deletion can still be asked", () => {
  const erasure = { instruction_id: "i", requested_at: "2026-11-05T00:00:00Z" };
  const stage = (evidence: object) => grantDeletionLine({ lifecycle: { erasure: { ...erasure, ...evidence } } } as never, () => "Dec 5")!;
  const page = (disposition: "keep" | "delete", line?: string) => render(React.createElement(AppPage, {
    app: stoppedApp, endings: [{ at: stoppedApp.stoppedAt, cause: "owner", deletionAsked: disposition === "delete", disposition }],
    connectionRows: [{ clientId: "cli_one", earlier: false, activeGrantIds: null, shownGrantIds: [], sources: [], limits: [], href: "/apps/x", technicalHref: "/apps/x/technical", words: "", ...(line ? { deletionLines: [line] } : {}) }],
  }));
  for (const [evidence, words, dated] of [
    [{}, "Deletion requested. The app has not asked for it yet.", false],
    [{ sent_at: "2026-11-06T00:00:00Z" }, "Your delete request was sent. The app has not confirmed that it got it.", false],
    [{ sent_at: "2026-11-06T00:00:00Z", receipt_reported_at: "2026-11-06T00:00:00Z", deletion_due_by: "2026-12-06T00:00:00Z" }, "The app confirmed the request. It must delete by Dec 5.", true],
  ] as const) {
    page("delete", stage(evidence));
    assert.ok(screen.getByText(/^Claude can’t read your data any more\./));
    assert.ok(screen.getByText(words));
    assert.equal(/must delete by/.test(document.body.textContent ?? ""), dated, "no deletion date before the app reports receipt");
    assert.equal(screen.queryByRole("button", { name: "Ask Claude to delete it" }), null);
    cleanup();
  }
  page("keep");
  assert.ok(screen.getByText("You let Claude keep the data it already has."));
  assert.ok(screen.getByRole("button", { name: "Ask Claude to delete it" }));
});

test("a delete request the app has not received yet says so once, beside the access it is about", async () => {
  const warning = "The app has not received this delete request yet.";
  const asked = { disposition_required: false, disposition: "delete", stage: "sent", warning };
  serverReview = () => [serverGrant("a", "gmail"), endedGrant("b", "notes", asked), endedGrant("c", "photos", asked)];
  const question = await askToRemove(oneApp);
  const ended = within(question).getByRole("region", { name: "Access that already ended" });
  assert.equal(within(ended).getAllByText(warning).length, 1);
  assert.match(ended.textContent ?? "", /Delete request already sent/);
  assert.equal(within(question).getAllByText(warning).length, 1);
});

test("condition 7: access the server ended says why, and keeps the question open with nothing chosen", async () => {
  serverReview = () => [endedGrant("a", "gmail")];
  render(React.createElement(AppPage, { app: stoppedApp, endings: [{ at: stoppedApp.stoppedAt, cause: "server", serverReason: "client_security_changed", deletionAsked: false }] }));
  assert.match(document.body.textContent ?? "", /This server ended this access .+ because Claude changed its security details/);
  assert.doesNotMatch(document.body.textContent ?? "", /You ended this access/);
  fireEvent.click(screen.getByRole("button", { name: "Choose what happens to it" }));
  const question = await screen.findByRole("alertdialog");
  await within(question).findByText(QUESTION_RE);
  assert.equal(question.querySelectorAll("input:checked").length, 0);
  assert.equal(submitOf(question).disabled, true);
});

test("condition 7: a server ending without an answer keeps its reason after the person ends later access themselves", () => {
  const server = { at: "2026-11-02T00:00:00Z", cause: "server" as const, serverReason: "client_security_changed" as const, deletionAsked: false };
  const own = { at: "2026-11-05T00:00:00Z", cause: "owner" as const, deletionAsked: false };
  const reasons = () => (document.body.textContent ?? "").match(/This server ended this access .+? because Claude changed its security details/g)?.length ?? 0;
  render(React.createElement(AppPage, { app: stoppedApp, endings: [server, own] }));
  assert.match(document.body.textContent ?? "", /You ended this access/);
  assert.equal(reasons(), 1);
  assert.ok(within(screen.getByRole("heading", { name: "Data it already has" }).closest("section")!).getByText(/^This server ended this access/));
  cleanup();

  render(React.createElement(AppPage, { app: stoppedApp, endings: [{ ...server, disposition: "keep" }, own] }));
  assert.equal(reasons(), 0, "an answered ending asks nothing any more");
  cleanup();

  render(React.createElement(AppPage, { app: stoppedApp, endings: [{ ...server, at: stoppedApp.stoppedAt }] }));
  assert.equal(reasons(), 1, "the latest ending's reason is said once");
  cleanup();

  // With full access the page's first sentence is about that, so the reason must stand beside the question.
  render(React.createElement(AppPage, { app: stoppedApp, fullAccess: React.createElement("p", {}, "Full access"), endings: [{ ...server, at: stoppedApp.stoppedAt }] }));
  assert.equal(reasons(), 1);
  cleanup();

  // Approved again: the same reason stands beside the question about the earlier data.
  render(React.createElement(AppPage, { app: oneApp, endings: [server, own] }));
  assert.ok(within(screen.getByRole("heading", { name: "Data from earlier access" }).closest("section")!).getByText(/^This server ended this access/));
  assert.equal(reasons(), 1);
});

test("a folded data source with its removal question open stays on the page, in its own block", async () => {
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading")!;
  const row = base.sourceAccess[0]!;
  const app = { ...base, sourceAccess: Array.from({ length: 10 }, (_, index) => ({
    ...structuredClone(row), name: `Data source ${index + 1}`, source: { ...row.source, connection_id: `many-${index}` },
  })) };
  render(React.createElement(AppPage, { app }));
  fireEvent.click(screen.getByRole("button", { name: "Show all 10" }));
  fireEvent.click(screen.getByRole("button", { name: "More actions for Data source 10" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Remove access to Data source 10" }));
  fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
  const question = screen.getByRole("alertdialog");
  assert.match(question.getAttribute("class") ?? "", /\brr-a-question\b/);
  assert.equal(document.querySelectorAll('[data-row="source"]').length, 9);
});

test("apps with one name are told apart by the day they were allowed", async () => {
  const { appRowData } = await import("./app-rows.tsx");
  const base = buildAppPractice("several").apps.find((app) => app.state === "reading")!;
  const first = { ...base, hrefId: "a", name: "Twin", since: "2026-12-09T10:00:00Z" };
  const second = { ...base, hrefId: "b", name: "Twin", since: "2026-12-11T10:00:00Z" };
  const line = (namesakes: typeof base[]) => appRowData(first, { now: Date.parse("2026-12-20T00:00:00Z"), zone: 0, namesakes }).second as string;
  assert.match(String(line([first, second])), /allowed Dec\s9$/);
  assert.doesNotMatch(String(line([first])), /allowed/);
});
