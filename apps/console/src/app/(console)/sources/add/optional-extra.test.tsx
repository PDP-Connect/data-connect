// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** An optional extra a source can save is not a sign-in: its pages use the connector's own words. */

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { extraActionWords, extraReason } from "../../lib/credential-setup-kind.ts";
import { visibleText } from "./banned-copy.ts";
import { KeyConnectBody, SignInConnectBody } from "./connect-bodies.tsx";
import { OptionalSignIn } from "./credential-fields.tsx";

Object.assign(globalThis, { React });

const SIGN_IN_WORDS = /sign[- ]?in details|password|reconnect|sent (only )?to|saved key/iu;
const service = { accounts: [], connectorKey: "invented", icon: null, name: "Invented", tier: null };
const extra = { description: "A folder holding invented copies, and its key.", label: "Optional invented backup" };
const fields = [
  { autocomplete: null, label: "Folder", name: "folder", placeholder: null, required: true, secret: false, type: "text" as const },
  { autocomplete: null, label: "Key", name: "key", placeholder: null, required: true, secret: true, type: "password" as const },
];

function words(page: React.ReactElement): string {
  return visibleText(renderToStaticMarkup(page));
}

test("the browser page offers the extra in the connector's words", () => {
  const capture = { checkboxName: "remember_sign_in_details", extra, fields, required: false };
  const offered = words(<SignInConnectBody canConnect capture={capture} service={service} />);
  assert.ok(offered.includes(extra.label));
  assert.doesNotMatch(offered, /Save my sign-in/u);
  const open = words(<OptionalSignIn checkboxName="x" extra={extra} fields={fields} home="server" initiallySaving name="Invented" />);
  assert.ok(open.includes(extra.description));
  assert.match(open, /Stored encrypted on your server\. Used only for this data source\./u);
  assert.doesNotMatch(open, SIGN_IN_WORDS);
});

test("an extra that comes as a file is offered with its reason and its own page, never as fields for a server path", () => {
  const importHref = "/connect/static-secret/invented";
  const capture = { checkboxName: "remember_sign_in_details", extra: { ...extra, description: "Optional. It brings the older records.", importHref }, fields, required: false };
  const html = renderToStaticMarkup(<SignInConnectBody canConnect capture={capture} service={service} />);
  const page = visibleText(html);
  assert.ok(html.includes(`href="${importHref}"`));
  assert.ok(page.includes("Add invented backup"));
  assert.ok(page.includes("It brings the older records."));
  assert.doesNotMatch(html, /type="checkbox"|name="folder"/u);
  // Signing in again is about the sign-in; the source's own page offers the import.
  assert.ok(!renderToStaticMarkup(<SignInConnectBody canConnect capture={capture} repairConnectionId="cin_1" service={service} />).includes(importHref));
});

test("the import page of an existing source leads back to that source", () => {
  const page = (mode: "new" | "replace") => renderToStaticMarkup(<KeyConnectBody action={() => undefined} blockers={[]} connectionId={mode === "replace" ? "cin_1" : undefined} credentialKind="secret_bundle" extra={{ ...extra, submitLabel: null }} fields={fields} helpUrl={null} keyIsOptional mode={mode} service={service} storageReady />);
  assert.ok(page("replace").includes('href="/data-sources/cin_1"'));
  assert.ok(!page("replace").includes('href="/data-sources/add"'));
  assert.ok(page("new").includes('href="/data-sources/add"'));
});

test("the import introduction keeps two linked accounts and counts the rest", () => {
  const names = ["Family", "Weekend", ...Array.from({ length: 9 }, (_, i) => "Other " + i)];
  const page = renderToStaticMarkup(<KeyConnectBody action={() => undefined} blockers={[]} credentialKind="secret_bundle"
    extra={{ ...extra, submitLabel: null }} fields={fields} fileUploadForm={(_, intro) => intro} helpUrl={null} keyIsOptional
    mode="new" service={{ ...service, accounts: names.map(displayName => ({ displayName, connectionId: displayName })) }} storageReady />);
  assert.match(page.replace(/<[^>]+>/g, ""), /You already have Family, Weekend and 9 more\. This adds another account\./);
  assert.deepEqual([...page.matchAll(/connection_id=(Family|Weekend)"/g)].map(match => match[1]), ["Family", "Weekend"]);
  assert.doesNotMatch(visibleText(page), /Other 0|This saves your Invented data/);
});

test("the reason drops a leading \"optional\" and is absent when the connector gives none", () => {
  assert.equal(extraReason("Optional. It brings the older records."), "It brings the older records.");
  assert.equal(extraReason("It brings the older records."), "It brings the older records.");
  assert.equal(extraReason("Optional."), undefined);
  assert.equal(extraReason(null), undefined);
});

test("the values page for the extra is not a sign-in or a reconnect, new or for an account", () => {
  for (const mode of ["new", "replace"] as const) {
    const page = words(<KeyConnectBody action={() => undefined} blockers={[]} connectionId={mode === "replace" ? "cin_1" : undefined} credentialKind="secret_bundle" extra={{ ...extra, submitLabel: "Keep the backup" }} fields={fields} helpUrl={null} keyIsOptional mode={mode} service={service} storageReady />);
    for (const said of [extra.label, extra.description, "Keep the backup", "Stored encrypted on your server. Used only for this data source."]) assert.ok(page.includes(said), `${mode}: ${said}`);
    assert.doesNotMatch(page, SIGN_IN_WORDS, mode);
  }
});

test("an optional username and password, as Goodreads declares, keeps its words", () => {
  const goodreads = { ...service, connectorKey: "goodreads", name: "Goodreads" };
  const saved = words(<OptionalSignIn checkboxName="x" fields={fields} home="server" initiallySaving name="Goodreads" />);
  assert.match(saved, /Save my sign-in so DataConnect can sign in again without me/u);
  assert.match(saved, /DataConnect saves your password encrypted on your server so it can sign in to Goodreads again\./u);
  const page = words(<KeyConnectBody action={() => undefined} blockers={[]} connectionId="cin_1" credentialKind="username_password" fields={fields} helpUrl={null} keyIsOptional mode="replace" service={goodreads} storageReady />);
  for (const said of ["Reconnect Goodreads", "Enter your sign-in details", "Use the account that this data source already copies.", "Your sign-in details are stored encrypted on your server. They are sent only to Goodreads."]) assert.ok(page.includes(said), said);
});

test("the source's page words drop a leading or trailing \"optional\"", () => {
  assert.equal(extraActionWords("Optional phone backup", false), "Add phone backup");
  assert.equal(extraActionWords("Optional: phone backup", true), "Change phone backup");
  assert.equal(extraActionWords("Phone backup (optional)", false), "Add Phone backup");
  assert.equal(extraActionWords("Optional", false), "Add Optional");
});

test("only a source whose capture is an extra is read for it, and it says whether one is saved", async () => {
  const reads: string[] = [];
  mock.module("../../lib/ref-client.ts", {
    namedExports: {
      getConnectionUploadSummary: async (id: string) => { if (id === "cin_unchecked") throw new Error("unavailable"); return { saved: id === "cin_imported", canAddFolder: id === "cin_imported", folderNext: id === "cin_reading" }; },
      getConnectionSetupStatus: async (id: string) => { reads.push(id); return { credential: { present: id === "cin_saved" } }; },
      getStaticSecretSetupIfAny: async (connectorId: string) => ({ ...(connectorId === "extra" && { file_upload: { description: "Optional. Older records.", folder_selection: true, acquisition_methods: [] } }), credential_capture: { label: "Backup", sign_in: connectorId !== "extra" } }),
    },
  });
  const { loadOptionalExtra } = await import("../../lib/saved-extra.ts");
  const optional = { setup: { credential_capture: { required: false } } };
  assert.deepEqual(await loadOptionalExtra(optional, "extra", "cin_saved", {}), { label: "Backup", reason: "Older records.", saved: true });
  assert.deepEqual(await loadOptionalExtra(optional, "extra", "cin_empty", {}), { label: "Backup", reason: "Older records.", saved: false });
  assert.equal(await loadOptionalExtra(optional, "sign-in", "cin_saved", {}), null);
  assert.equal(await loadOptionalExtra({ setup: { credential_capture: { required: true } } }, "extra", "cin_saved", {}), null);
  // Signed in at the service itself: the extra would take the place of that sign-in.
  assert.equal(await loadOptionalExtra(optional, "extra", "cin_saved", { source_binding_kind: "provider_auth_account" }), null);
  assert.deepEqual(await loadOptionalExtra(optional, "extra", "cin_imported", {}), {
    label: "Backup", reason: "Older records.", saved: true,
    folder: { label: "Add the folder that goes with this file", unfinished: null },
  });
  // While the file is still being read, the folder is already linked, as the next part.
  assert.deepEqual((await loadOptionalExtra(optional, "extra", "cin_reading", {}))?.folder, {
    label: "Add the folder that goes with this file", unfinished: null, next: true,
  });
  assert.deepEqual(reads, ["cin_saved", "cin_empty", "cin_imported", "cin_reading"]);
  const unchecked = await loadOptionalExtra(optional, "extra", "cin_unchecked", {});
  assert.equal(unchecked?.saved, null);
  assert.equal(extraActionWords("Backup", unchecked?.saved ?? null), "Backup");
  // A source that was removed or never finished setup, or that could not be read, is not given the folder link.
  for (const source of [{ revoked_at: "2026-12-01T00:00:00Z" }, { status: "revoked" }, { source_visibility: "setup_failed" }, undefined]) {
    assert.equal((await loadOptionalExtra(optional, "extra", "cin_imported", source as never))?.folder, undefined, JSON.stringify(source));
  }
});
