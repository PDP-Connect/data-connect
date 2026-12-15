// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PendingApproval } from "../lib/ref-client.ts";
import { PendingApprovalRow, PendingDenyAddress } from "./pending-approval-row.tsx";
import { pendingClientIdentity } from "./app-access-words.ts";
import { requestIdentityUnreadable } from "./request-identity.ts";

(globalThis as { React?: typeof React }).React = React;

const DENY_LABEL_RE = /Don’t allow/;
const NO_APPROVAL_RE = />Approve<|issue grant/;
const REVIEW_LABEL_RE = />Review</;

function noAction(): void {
  // Rendering proof only.
}

test("pending approval queue renders Review and a confirmed Don’t allow action, never approval", () => {
  const approval: PendingApproval = {
    approval_id: "apr_queue_only",
    batch: false,
    client: { display_name: "Concert finder", registered_at: null, return_host: "music.example", verified_domain: null },
    client_id: "https://music.example/client",
    created_at: "2026-08-11T12:00:00.000Z",
    grant_preview: { source: { id: "github", kind: "connector" }, streams: [{ name: "saved_tracks" }] },
    kind: "consent",
    object: "approval",
  };
  const html = renderToStaticMarkup(React.createElement(PendingApprovalRow, { appName: "Concert finder", approval, denyAction: noAction }));
  // apps-repair.md P2: the waiting row title uses the app name supplied from request details.
  assert.match(html, /Says it is Concert finder\./);
  assert.doesNotMatch(html, /Approve only if you started this yourself a moment ago\./);
  assert.match(html, /rr-g-row__name/);
  assert.match(html, /rr-g-row__second[^>]*>Wants to read Github · /);
  assert.match(html, /rr-app-pending-actions/);
  assert.match(html, REVIEW_LABEL_RE);
  assert.match(html, DENY_LABEL_RE);
  assert.match(html, /Wants to read Github/);
  assert.doesNotMatch(html, /<details|Saved tracks/);
  const source = readFileSync(new URL("./pending-approval-row.tsx", import.meta.url), "utf8");
  for (const field of ['name="kind" type="hidden" value={approval.kind}', 'name="approval_id" type="hidden" value={approval.approval_id}', 'name="deny_confirmation" type="hidden" value="yes"']) assert.ok(source.includes(field));
  assert.match(source, /denyDialogWords\(appName, unchecked\)/);
  assert.match(source, /\{deny\.text\}/);
  assert.match(source, /onClick=\{\(\) => setConfirming\(false\)\}/);
  assert.doesNotMatch(html, NO_APPROVAL_RE);
  const visible = html.replace(/<details\b[\s\S]*?<\/details>/g, "");
  assert.doesNotMatch(visible, /\b(grant|bearer|scope|manifest|stream|connector|OAuth|PKCE)\b/i);
});

test("deny confirmation explains a claimed address without presenting it as verified", () => {
  const client = { display_name: "Notebook", registered_at: null, return_host: "notebook.example", verified_domain: null };
  const render = (value: PendingApproval["client"] | readonly PendingApproval["client"][], unchecked = false) =>
    renderToStaticMarkup(React.createElement(PendingDenyAddress, { clients: Array.isArray(value) ? value : [value], unchecked }));
  assert.match(render(client), /Address included with this request: <bdi>notebook\.example<\/bdi>/);
  assert.match(render(client), /DataConnect hasn’t verified this address/);
  assert.match(render({ ...client, verified_domain: "notebook.example" }), /notebook\.example/);
  assert.doesNotMatch(render({ ...client, verified_domain: "notebook.example" }), /hasn’t verified/);
  assert.equal(render(client, true), "");
  assert.equal(render({ ...client, return_host: null }), "");
  assert.equal(render({ ...client, return_host: "this computer" }), "");
  // A verified domain for some other host does not vouch for this address.
  assert.match(render({ ...client, verified_domain: "other.example" }), /DataConnect hasn’t verified this address/);
  // The server records the verified domain without www. or a port; the return host keeps both, plus
  // any trailing dot and case. Spelling alone never marks a verified address unverified.
  for (const return_host of ["www.notebook.example", "notebook.example:8443", "www.notebook.example:443", "notebook.example.", "NOTEBOOK.EXAMPLE", "Www.Notebook.Example.:8443"]) {
    const html = render({ ...client, return_host, verified_domain: "notebook.example" });
    assert.ok(html.includes(return_host), return_host);
    assert.doesNotMatch(html, /hasn’t verified/, return_host);
  }
  // Grouped deny refuses every grouped request, so every distinct return address is named, each
  // with its own warning, including spellings with different www. or port.
  const grouped = render([
    { ...client, return_host: "www.notebook.example", verified_domain: "notebook.example" },
    { ...client, return_host: "notebook.example:8443", verified_domain: "notebook.example" },
    { ...client, return_host: "elsewhere.example", verified_domain: null },
  ]);
  assert.match(grouped, /Addresses included with these requests:/);
  assert.match(grouped, /<bdi>www\.notebook\.example<\/bdi>/);
  assert.match(grouped, /<bdi>notebook\.example:8443<\/bdi>/);
  assert.match(grouped, /<bdi>elsewhere\.example<\/bdi>\. DataConnect hasn’t verified this address\./);
  assert.equal(grouped.match(/hasn’t verified/g)?.length, 1);
});

test("a grouped denial attributes the warning to the exact unverified return address in either order", () => {
  const client = { display_name: "Notebook", registered_at: null };
  const verified = { ...client, return_host: "www.notebook.example", verified_domain: "notebook.example" };
  const unverified = { ...client, return_host: "notebook.example:8443", verified_domain: null };
  for (const clients of [[verified, unverified], [unverified, verified]]) {
    const html = renderToStaticMarkup(React.createElement(PendingDenyAddress, { clients, unchecked: false }));
    assert.match(html, /<bdi>www\.notebook\.example<\/bdi>\.<\/p>/);
    assert.match(html, /<bdi>notebook\.example:8443<\/bdi>\. DataConnect hasn’t verified this address\./);
    assert.equal(html.match(/hasn’t verified/g)?.length, 1);
  }
});

test("the waiting row names no return address; only the deny confirmation does", () => {
  const approval: PendingApproval = {
    approval_id: "apr_grouped",
    batch: false,
    client: { display_name: "Notebook", registered_at: null, return_host: "first-return.example", verified_domain: null },
    client_id: "cli_grouped",
    created_at: "2026-08-11T12:00:00.000Z",
    grant_preview: null,
    kind: "consent",
    object: "approval",
  };
  const second: PendingApproval = {
    ...approval,
    approval_id: "apr_grouped_2",
    client: { display_name: "Notebook", registered_at: null, return_host: "second-return.example", verified_domain: "second-return.example" },
  };
  const html = renderToStaticMarkup(
    React.createElement(PendingApprovalRow, { appName: "Notebook", approval, denyAction: noAction, requests: [approval, second] })
  );
  assert.doesNotMatch(html, /first-return\.example|second-return\.example/);
  const source = readFileSync(new URL("./pending-approval-row.tsx", import.meta.url), "utf8");
  assert.match(source, /confirming \? \(/);
  assert.match(source, /<PendingDenyAddress clients=\{requests\.map\(\(request\) => request\.client\)\} unchecked=\{unchecked\} \/>/);
});

test("a damaged request is listed with Dismiss only: no Review, no Allow, no app name", () => {
  const approval: PendingApproval = {
    approval_id: "apr_damaged",
    batch: false,
    client_id: null,
    created_at: "2026-11-29T12:00:00.000Z",
    damaged: true,
    grant_preview: { source: null, streams: [] },
    kind: "consent",
    object: "approval",
  };
  const html = renderToStaticMarkup(React.createElement(PendingApprovalRow, { appName: "An app that gave no name", approval, denyAction: noAction }));
  assert.match(html, /This request is damaged, so it can’t be allowed\. You can dismiss it\./);
  assert.match(html, /Dismiss<\/button>/);
  assert.match(html, /name="approval_id"[^>]*value="apr_damaged"/);
  assert.match(html, /name="deny_confirmation"[^>]*value="yes"/);
  assert.doesNotMatch(html, REVIEW_LABEL_RE);
  assert.doesNotMatch(html, /Allow|href=/);
});


test("approval rows distinguish local, owner-set-up and unnamed requests", () => {
  const publicClient = { display_name: "Notebook", registered_at: "2026-08-11T11:59:00Z", return_host: "notebook.example", verified_domain: null };
  for (const [appName, client, lines] of [
    ["Notebook", publicClient, ["Says it is Notebook.", "After you approve, you go back to notebook.example."]],
    ["Notebook", { ...publicClient, return_host: "this computer" }, ["Says it is Notebook.", "After you approve, you come back to this computer."]],
    ["Notebook", { ...publicClient, set_up_on_server: true, verified_domain: "server.example" }, ["Notebook · set up on this server"]],
    ["An app that gave no name", { ...publicClient, display_name: null, return_host: null }, ["An app that gave no name.", "No address given."]],
    ["An app that gave no name", null, ["An app that gave no name.", "DataConnect can’t tell where you go after you approve."]],
  ] as const) {
    const approval: PendingApproval = {
      approval_id: "apr_words",
      batch: false,
      client,
      client_id: "cli_words",
      created_at: "2026-08-11T12:00:00Z",
      grant_preview: null,
      kind: "consent",
      object: "approval",
    };
    const html = renderToStaticMarkup(React.createElement(PendingApprovalRow, { appName, approval, denyAction: noAction }));
    assert.ok(html.includes(lines[0]), lines[0]);
    const identity = pendingClientIdentity(appName, client, requestIdentityUnreadable(approval));
    if (lines[1]) {
      assert.equal(identity.address, lines[1], "review keeps the identity detail");
      assert.ok(!html.includes(lines[1]), "the list does not repeat the review detail");
    }
    assert.equal(Boolean(identity.warning), !lines[0].includes("set up on this server"));
    assert.doesNotMatch(html, /Approve only if you started this yourself a moment ago\./);
    assert.doesNotMatch(html, /registered|not verified/i);
  }
});

test("a shared return host never reads as verified in the deny confirmation, even when the verified domain matches", async () => {
  const { returnHostMatchesVerifiedDomain } = await import("./app-access.ts");
  for (const [host, verified] of [["localhost:8443", "localhost"], ["127.0.0.1:8443", "127.0.0.1"], ["www.localhost", "localhost"], ["192.168.1.20", "192.168.1.20"], ["printer.local", "printer.local"]]) {
    assert.equal(returnHostMatchesVerifiedDomain(host, verified), false, host);
  }
  assert.equal(returnHostMatchesVerifiedDomain("notebook.example:8443", "notebook.example"), true);
});

