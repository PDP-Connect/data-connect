// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The import form: the name of a second account, and a file that comes with a folder. */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { CredentialFieldSpec } from "../../../sources/add/credential-fields.tsx";
import type { StaticSecretSetup } from "../../../lib/ref-client.ts";
import { readImportStep } from "./import-journey.ts";
import { listImportFolder } from "./import-folder.ts";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
Object.assign(globalThis, {
  React,
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  FormData: dom.window.FormData,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const setup: NonNullable<StaticSecretSetup["file_upload"]> = {
  accepted_file_extensions: [], accepted_file_names: ["backup.db"], acquisition_methods: [], directory_field: "folder",
  folder_selection: false, help_text: null, label: "Backup file", max_file_bytes: null,
};

async function mount(askNameFor?: string, own: Partial<typeof setup> = {}, options: {
  connectionId?: string; fields?: readonly CredentialFieldSpec[]; firstStepIntro?: React.ReactNode; fromComputerLink?: boolean; linkedFromSource?: boolean;
} = {}) {
  const { createRoot } = await import("react-dom/client");
  const { ConnectionFileUploadForm } = await import("./connection-file-upload-form.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <ConnectionFileUploadForm allowSkip askNameFor={askNameFor} connectionId={options.connectionId} connectorId="invented"
      fields={options.fields ?? []} firstStepIntro={options.firstStepIntro} fromComputerLink={options.fromComputerLink ?? false} linkedFromSource={options.linkedFromSource ?? false} initialStep={readImportStep(new URL(dom.window.location.href).searchParams.get("import_step") ?? undefined)}
      setup={{ ...setup, ...own }} skip={() => undefined} skipDraft={() => undefined} sourceName="Invented" />,
  ));
  return { container, close: () => act(async () => { root.unmount(); container.remove(); }) };
}

test("the import page asks for a name when another account exists, and sends it with the new account", async (t) => {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    return new Response(JSON.stringify({ error: { message: "Stopped here." } }), { status: 503 });
  });
  const { container, close } = await mount("Invented");
  t.after(close);
  const name = container.querySelector<HTMLInputElement>("#connection-upload-name")!;
  assert.ok(name);
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(name, "Invented, work");
    name.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  const file = container.querySelector<HTMLInputElement>("#connection-upload-file")!;
  Object.defineProperty(file, "files", { configurable: true, value: [Object.assign(new File(["x"], "backup.db"), { webkitRelativePath: "" })] });
  await act(async () => { file.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
  await act(async () => { file.form!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  assert.deepEqual(sent, [{ url: "/_ref/connectors/invented/draft-connection", body: { setup_fields: {}, display_name: "Invented, work" } }]);
  // Continuing without a file keeps the name too.
  assert.equal(container.querySelector<HTMLInputElement>('input[type="hidden"][name="display_name"]')?.value, "Invented, work");
});

test("a first account is not asked for a name", async (t) => {
  const { container, close } = await mount();
  t.after(close);
  assert.equal(container.querySelector("#connection-upload-name"), null);
});

test("a name entered after reloading step three stays editable and is sent in full", async (t) => {
  const sent: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ error: { message: "Stopped here." } }, { status: 503 });
  });
  dom.window.history.replaceState(null, "", "/?import_step=file");
  const { container, close } = await mount("Invented", inventedMethods, { fields: [field] });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  for (const value of ["M", "Mo", "Mom"]) {
    await input(container, "connection-upload-name", value);
    assert.equal(container.querySelector<HTMLInputElement>("#connection-upload-name")?.value, value);
  }
  await input(container, "upload-detail-recovery", "test-key");
  await chooseFile(container, new File(["backup"], "backup.db"));
  await act(async () => {
    container.querySelector("form")?.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  });
  assert.deepEqual(sent, [{ setup_fields: {}, display_name: "Mom" }]);
});

test("a new import offers the file first even when its source accepts a folder", async (t) => {
  const { container, close } = await mount(undefined, { folder_selection: true });
  t.after(close);
  assert.ok(container.querySelector("#connection-upload-file"));
  assert.equal(container.querySelector("#connection-upload-folder"), null);
  assert.doesNotMatch(container.textContent, /No file chosen|Choose the folder/);
  assert.match(container.textContent, /Choose the file first/);
});

const field: CredentialFieldSpec = {
  autocomplete: null, helpText: "Open the source.\nSave the recovery value.", label: "Recovery value", name: "recovery",
  placeholder: null, required: true, secret: true, type: "password",
};
const inventedMethods = {
  acquisition_methods: [
    { label: "1. Prepare the archive", detail: "Open the source. Save the archive.", help_url: null, posture: "primary" },
    { label: "Add attachments", detail: "Choose the folder.", help_url: null, posture: "secondary" },
    { label: "Use a computer instead", detail: "Copy the folder.", help_url: null, posture: "secondary" },
    { label: "Lost the recovery value", detail: "Contact the source.", help_url: null, posture: "advanced" },
  ],
  folder_selection: true,
};

function button(container: HTMLElement, name: string) {
  const found = [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === name);
  assert.ok(found, "expected button " + name);
  return found;
}

async function click(container: HTMLElement, name: string) {
  await act(async () => button(container, name).click());
}

async function input(container: HTMLElement, id: string, value: string) {
  const element = container.querySelector<HTMLInputElement>("#" + id);
  assert.ok(element);
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}

async function chooseFile(container: HTMLElement, file: File, id = "connection-upload-file") {
  const element = container.querySelector<HTMLInputElement>("#" + id);
  assert.ok(element);
  Object.defineProperty(element, "files", { configurable: true, value: [file] });
  await act(async () => { element.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
}

test("account name and introduction stay on the first step until a reload loses the name", async (t) => {
  dom.window.history.replaceState(null, "", "/");
  const options = { fields: [field], firstStepIntro: <p>Fixture introduction</p> };
  let mounted = await mount("Invented", inventedMethods, options);
  t.after(async () => { await mounted.close(); dom.window.history.replaceState(null, "", "/"); });
  assert.match(mounted.container.textContent, /Fixture introduction/);
  await input(mounted.container, "connection-upload-name", "Work");
  await input(mounted.container, "upload-detail-recovery", "private");
  await click(mounted.container, "Next");
  await click(mounted.container, "Next");
  assert.doesNotMatch(mounted.container.textContent, /Fixture introduction|Name for this account/);
  await mounted.close();
  mounted = await mount("Invented", inventedMethods, options);
  assert.match(mounted.container.textContent, /Name for this account/);
  assert.doesNotMatch(mounted.container.textContent, /Fixture introduction/);
});

test("guidance and file selection resume after reload without persisting the recovery value", async (t) => {
  const secret = "fixture-private-recovery";
  dom.window.history.replaceState(null, "", "/");
  let mounted = await mount(undefined, inventedMethods, { fields: [field] });
  t.after(async () => {
    await mounted.close();
    dom.window.history.replaceState(null, "", "/");
  });
  assert.match(mounted.container.textContent, /Step 1.*Recovery value/);
  await click(mounted.container, "Need help?");
  assert.match(mounted.container.textContent, /Lost the recovery value/);
  await click(mounted.container, "Show");
  assert.equal(mounted.container.querySelector<HTMLInputElement>("#upload-detail-recovery")?.type, "text");
  await input(mounted.container, "upload-detail-recovery", secret);
  await click(mounted.container, "Next");
  assert.equal(dom.window.location.search, "?import_step=instructions-0");
  await mounted.close();
  mounted = await mount(undefined, inventedMethods, { fields: [field] });
  assert.match(mounted.container.textContent, /Step 2.*Prepare the archive/);
  await click(mounted.container, "Next");
  assert.equal(dom.window.location.search, "?import_step=file");
  await mounted.close();
  mounted = await mount(undefined, inventedMethods, { fields: [field] });
  assert.match(mounted.container.textContent, /Step 3.*Backup file/);
  const file = new File(["fixture"], "backup.db", { lastModified: Date.UTC(2026, 11, 3, 12) });
  await chooseFile(mounted.container, file);
  assert.match(mounted.container.textContent, /backup\.db.*saved/);
  assert.equal(button(mounted.container, "Import").disabled, true);
  assert.equal(mounted.container.querySelector<HTMLInputElement>("#upload-detail-recovery")?.value, "");
  assert.doesNotMatch(dom.window.location.href + JSON.stringify(dom.window.sessionStorage) + JSON.stringify(dom.window.localStorage),
    new RegExp(secret));
});

test("a value whose words are one line is asked for with the file, after the steps that explain it", async (t) => {
  dom.window.history.replaceState(null, "", "/?import_step=key");
  const short = { ...field, helpText: "The value you saved." };
  const { container, close } = await mount(undefined, inventedMethods, { fields: [short] });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  assert.match(container.textContent, /Step 1.*Prepare the archive/);
  assert.equal(container.querySelector("#upload-detail-recovery"), null);
  await click(container, "Next");
  assert.match(container.textContent, /Step 2.*Backup file.*The value you saved\..*Stored encrypted/);
  assert.doesNotMatch(container.textContent, /Enter your/);
  await chooseFile(container, new File(["backup"], "backup.db"));
  assert.equal(button(container, "Import").disabled, true);
  await input(container, "upload-detail-recovery", "private");
  assert.equal(button(container, "Import").disabled, false);
});

test("choosing the file says what it is called and offers the steps again", async (t) => {
  dom.window.history.replaceState(null, "", "/?import_step=file");
  const { container, close } = await mount(undefined, { ...inventedMethods, help_text: "It is in the exports folder." });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  assert.match(container.textContent, /It is in the exports folder\.The file is named backup\.db\./);
  assert.match(container.textContent, /See the steps again.*Open the source\.Save the archive\./);
});

test("a file name the connector already gives is not said twice", async (t) => {
  dom.window.history.replaceState(null, "", "/?import_step=file");
  const { container, close } = await mount(undefined, { help_text: "Choose backup.db in the exports folder." });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  assert.doesNotMatch(container.textContent, /The file is named|See the steps again/);
});

test("while the file is read the page says that the folder comes next and where to find it", async (t) => {
  const reading = { id: "file", state: "ready", run_id: "reading", checking_for_sign_in: false, files: [], primary_name: "backup.db", saved_at: 1 };
  t.mock.method(globalThis, "fetch", async () => Response.json({ upload: reading, current: null, earlier: [], stored_bytes: 1, status: "draft" }));
  // A source whose page has no link to the folder step is not said to have one.
  for (const [folder_selection, linkedFromSource] of [[true, true], [true, false], [false, true]] as const) {
    dom.window.history.replaceState(null, "", "/?connection_id=invented-source");
    const { container, close } = await mount(undefined, { ...inventedMethods, folder_selection }, { connectionId: "invented-source", linkedFromSource });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.match(container.textContent, /Adding your data…You can close this page\./);
    assert.equal(/Next: Add attachments.*when this part is done\./.test(container.textContent), folder_selection);
    assert.equal(/You find it under Data sources > Invented\./.test(container.textContent), folder_selection && linkedFromSource);
    assert.equal(Boolean(container.querySelector('a[href="/data-sources/invented-source"]')), folder_selection && linkedFromSource);
    await close();
  }
  dom.window.history.replaceState(null, "", "/");
});

test("while data is added the page counts what has arrived, and shows no count it cannot stand behind", async (t) => {
  const reading = { id: "file", state: "ready", run_id: "reading", checking_for_sign_in: false, files: [], primary_name: "backup.db", saved_at: 1 };
  const batch = (records_accepted: number) => ({ event_type: "run.batch_ingested", stream_id: "notes", data: { records_accepted } });
  let truncated = false;
  t.mock.method(globalThis, "fetch", async (url: string | URL) => String(url).startsWith("/_ref/runs/reading/timeline")
    ? Response.json({ data: [batch(1200), batch(34)], truncated })
    : Response.json({ upload: reading, current: null, earlier: [], stored_bytes: 1, status: "draft" }));
  for (const cut of [false, true]) {
    truncated = cut;
    dom.window.history.replaceState(null, "", "/?connection_id=invented-source");
    const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.match(container.textContent, /Adding your data…/);
    assert.equal(container.textContent.includes("1,234 records added so far."), !cut);
    assert.doesNotMatch(container.textContent, /minutes?|remaining|left/i);
    await close();
  }
  dom.window.history.replaceState(null, "", "/");
});

test("the file step reached directly shows the key's words, and asks again only after an interrupted upload", async (t) => {
  const staged = { id: "part", state: "uploading", files: [{ path: "backup.db", size: 8, offset: 0, sha256: "0" }], primary_name: "backup.db" };
  for (const [upload, again] of [[null, false], [staged, true]] as const) {
    t.mock.method(globalThis, "fetch", async () => Response.json({ upload, current: null, earlier: [], stored_bytes: 0, status: "draft" }));
    dom.window.history.replaceState(null, "", "/?connection_id=invented-source&import_step=file");
    const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source", fields: [field] });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.match(container.textContent, /Save the recovery value\./);
    assert.equal(/Enter your recovery value again/.test(container.textContent), again);
    await close();
  }
  dom.window.history.replaceState(null, "", "/");
});

test("the wrong-key screen shows how to get the key", async (t) => {
  t.mock.method(globalThis, "fetch", async () => reply({ ...accepted, state: "wrong_key" }));
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source", fields: [field] });
  t.after(close);
  assert.match(container.textContent, /doesn’t open backup\.db.*Save the recovery value\./);
});

test("the file step names every accepted file that the source's words leave out", async () => {
  for (const [names, endings, words, said] of [
    [["notes.db", "notes.bak"], [], "Copy notes.db from the device.", "The file is named notes.db or notes.bak."],
    [[], [".db"], "Open sample.dbx and export.", "The file name ends in .db."],
    [["notes.db"], [".zip"], "Copy notes.db.", "The file is named notes.db, or its name ends in .zip."],
    [["notes.db"], [".zip"], "Copy notes.db, or the .zip.", null],
  ] as const) {
    dom.window.history.replaceState(null, "", "/?import_step=file");
    const { container, close } = await mount(undefined, { accepted_file_names: [...names], accepted_file_extensions: [...endings], help_text: words });
    assert.equal(/The file (is named|name ends in)[^]*?\.(?=Choose|$)/u.test(container.textContent), said !== null, words);
    if (said) assert.ok(container.textContent.includes(said), words);
    await close();
  }
  dom.window.history.replaceState(null, "", "/");
});

test("the count is not asked for again after three failures in a row", async (t) => {
  const reading = { id: "file", state: "ready", run_id: "failing", checking_for_sign_in: false, files: [], primary_name: "backup.db", saved_at: 1 };
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL) => {
    if (!String(url).startsWith("/_ref/runs/")) return reply(reading, null);
    reads += 1;
    return Response.json({ error: { message: "Unavailable." } }, { status: 503 });
  });
  const later: Array<() => void> = [];
  const real = dom.window.setTimeout.bind(dom.window);
  t.mock.method(dom.window, "setTimeout", (callback: () => void, delay?: number) => {
    if (delay !== 30_000) return real(callback, delay);
    later.push(callback);
    return 0;
  });
  const { close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  t.after(close);
  for (let turn = 0; turn < 6; turn += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { later.shift()?.(); });
  }
  assert.equal(reads, 3);
});

const accepted = {
  id: "primary", state: "opened", run_id: "accepted", files: [], primary_name: "backup.db", finished_at: 100, saved_at: 100,
  records_copied: 1,
};
function reply(upload: unknown = null, current: unknown = null, extra: object = {}) {
  return Response.json({ upload, current, earlier: [], status: "active", stored_bytes: 0, folder_reuse: true, ...extra });
}

test("the native folder chooser shows its wait from the tap, changes it at 40 minutes and clears it on cancel", async (t) => {
  t.mock.method(globalThis, "fetch", async () => reply(accepted, accepted));
  Object.defineProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: true });
  t.after(() => Reflect.deleteProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory"));
  let tick: () => void = () => undefined;
  let now = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.method(dom.window, "setInterval", (callback: () => void) => { tick = callback; return 1; });
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  t.after(close);
  const folder = container.querySelector<HTMLInputElement>("#connection-upload-folder")!;
  await act(async () => folder.click());
  assert.match(container.textContent, /0:00 so far/);
  now = 7_000;
  await act(async () => tick());
  assert.equal(container.querySelector('[role="timer"]')?.textContent, "0:07 so far");
  assert.equal(container.querySelector('[role="timer"]')?.getAttribute("aria-live"), "off");
  now = 40 * 60_000;
  await act(async () => tick());
  assert.match(container.textContent, /This is taking longer than usual/);
  await act(async () => { folder.dispatchEvent(new dom.window.Event("cancel", { bubbles: true })); });
  assert.doesNotMatch(container.textContent, /Waiting for your browser|This is taking longer/);
  assert.equal(container.querySelector("[role=alert]"), null);
});

test("the computer link points to the same source’s folder step after reload", async (t) => {
  t.mock.method(globalThis, "fetch", async () => reply(accepted, accepted));
  const options = { connectionId: "invented-source" };
  dom.window.history.replaceState(null, "", "/?import_step=folder");
  let mounted = await mount(undefined, inventedMethods, options);
  t.after(async () => { await mounted.close(); dom.window.history.replaceState(null, "", "/"); });
  await click(mounted.container, "Use a computer instead");
  assert.match(mounted.container.textContent, /connection_id=invented-source&import_step=folder/);
  assert.ok(button(mounted.container, "Copy the link"));
  assert.equal(mounted.container.querySelectorAll("ol li").length, 2);
  await mounted.close();
  mounted = await mount(undefined, inventedMethods, options);
  assert.match(mounted.container.textContent, /On the computer, open this address/);
  const historyLength = dom.window.history.length;
  await act(async () => {
    const returned = new Promise<void>(resolve => dom.window.addEventListener("popstate", () => resolve(), { once: true }));
    button(mounted.container, "Back").click();
    await returned;
  });
  assert.equal(new URL(dom.window.location.href).searchParams.get("import_step"), "folder");
  assert.equal(dom.window.history.length, historyLength);
});

test("a shared computer link shows only the copied-folder instruction and picker", async (t) => {
  Object.defineProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: true });
  t.after(() => Reflect.deleteProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory"));
  t.mock.method(globalThis, "fetch", async () => reply(accepted, accepted));
  dom.window.history.replaceState(null, "", "/?import_step=folder&computer_link=1");
  const mounted = await mount(undefined, inventedMethods, { connectionId: "invented-source", fromComputerLink: true });
  t.after(async () => { await mounted.close(); dom.window.history.replaceState(null, "", "/"); });
  assert.match(mounted.container.textContent, /Choose the folder you copied from the phone/);
  assert.doesNotMatch(mounted.container.textContent, /Use a computer instead|Import finished|half an hour|Need help/);
  assert.ok(mounted.container.querySelector("#connection-upload-folder"));
});

test("the shared computer link offers a ZIP in a browser without folder pickers", async (t) => {
  t.mock.method(globalThis, "fetch", async () => reply(accepted, accepted));
  dom.window.history.replaceState(null, "", "/?import_step=folder&computer_link=1");
  const mounted = await mount(undefined, inventedMethods, { connectionId: "invented-source", fromComputerLink: true });
  t.after(async () => { await mounted.close(); dom.window.history.replaceState(null, "", "/"); });
  assert.equal(mounted.container.querySelector("#connection-upload-folder"), null);
  assert.match(mounted.container.textContent, /Choose a ZIP of the folder you copied/);
  const picker = mounted.container.querySelector<HTMLInputElement>("#connection-upload-zip");
  assert.equal(picker?.accept, ".zip");
  assert.equal(picker?.disabled, false);
  assert.doesNotMatch(mounted.container.textContent, /try another browser|Use a computer instead/);
});

test("a stopped folder on the shared computer link only offers to choose it again when nothing was saved", async (t) => {
  t.mock.method(globalThis, "fetch", async () => reply({
    ...accepted, id: "unfinished", state: "uploading", reused_primary: true,
    folder: { file_count: 1, total_bytes: 20, received_bytes: 0 },
  }, accepted));
  dom.window.history.replaceState(null, "", "/?import_step=folder&computer_link=1");
  const mounted = await mount(undefined, inventedMethods, { connectionId: "invented-source", fromComputerLink: true });
  t.after(async () => { await mounted.close(); dom.window.history.replaceState(null, "", "/"); });
  assert.match(mounted.container.textContent, /The upload stopped\. Nothing is saved yet\./);
  assert.match(mounted.container.textContent, /Choose the folder again\. Your browser has to open the whole folder again first\./);
  assert.doesNotMatch(mounted.container.textContent, /isn’t sent again|7 days|Use a computer instead/);
  await click(mounted.container, "Delete this upload");
  assert.match(mounted.container.textContent, /Delete this upload\? What is already imported and your original files stay\./);
});

test("a waiting sign-in survives reload and the import screen changes once the person signs in", async (t) => {
  const waiting = { ...accepted, state: "ready", waiting_for_sign_in: true, checking_for_sign_in: true, run_id: "fixture-sign-in" };
  let seen = { ...waiting, waiting_for_sign_in: false };
  let refresh: () => void = () => undefined;
  t.mock.method(dom.window, "setInterval", (callback: () => void) => { refresh = callback; return 1; });
  t.mock.method(globalThis, "fetch", async () => reply(seen));
  const options = { connectionId: "invented-source", fields: [field] };
  let mounted = await mount(undefined, inventedMethods, options);
  t.after(() => mounted.close());
  assert.match(mounted.container.textContent, /Keep this page open for a moment. Invented may need your sign-in/);
  assert.doesNotMatch(mounted.container.textContent, /You can close this page/);
  seen = waiting;
  await act(async () => refresh());
  assert.match(mounted.container.textContent, /Step 4Sign in to Invented/);
  assert.doesNotMatch(mounted.container.textContent, /Step 4 of 4/);
  assert.equal(mounted.container.querySelector("a[href*='fixture-sign-in']")?.getAttribute("href"), "/sync-history/fixture-sign-in/stream");
  await mounted.close();
  mounted = await mount(undefined, inventedMethods, options);
  assert.match(mounted.container.textContent, /Sign in to Invented/);
  seen = { ...waiting, waiting_for_sign_in: false, checking_for_sign_in: false };
  await act(async () => refresh());
  assert.match(mounted.container.textContent, /Adding your data/);
  assert.match(mounted.container.textContent, /You can close this page/);
  assert.doesNotMatch(mounted.container.textContent, /Sign in to Invented/);
});

test("wrong details can be fixed without sending the file again", async (t) => {
  const wrong = { ...accepted, state: "wrong_key" };
  const calls: Array<{ url: string; body: unknown }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ upload: { ...wrong, state: "ready", run_id: null }, status: "paused" });
    }
    return reply(wrong);
  });
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source", fields: [field] });
  t.after(close);
  assert.match(container.textContent, /doesn’t open backup.db/);
  await input(container, "upload-detail-recovery", "corrected");
  await click(container, "Try again");
  assert.deepEqual(calls, [{ url: "/_ref/connections/invented-source/file-upload/primary/submit", body: { fields: { recovery: "corrected" } } }]);
});

test("a folder without a usable saved file offers to choose it again", async (t) => {
  Object.defineProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: true });
  t.after(() => Reflect.deleteProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory"));
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => init?.method === "POST"
    ? Response.json({ error: { code: "upload_no_reusable_primary" } }, { status: 409 }) : reply(accepted, accepted));
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source", fields: [field] });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  await act(async () => container.querySelector<HTMLInputElement>("#connection-upload-folder")!.click());
  const file = new File(["fixture"], "extra.txt");
  Object.defineProperty(file, "webkitRelativePath", { value: "Extras/extra.txt" });
  await chooseFile(container, file, "connection-upload-folder");
  assert.match(container.textContent, /Choose backup.db again, then the folder/);
  assert.ok(container.querySelector("#connection-upload-file"));
});

test("a completed single-file source with no folder and no fields offers only a new file", async (t) => {
  t.mock.method(globalThis, "fetch", async () => reply(accepted, accepted));
  const { container, close } = await mount(undefined, {}, { connectionId: "invented-source" });
  t.after(close);
  assert.match(container.textContent, /Import finished. 1 record saved/);
  await click(container, "Import a newer file");
  assert.ok(container.querySelector("#connection-upload-file"));
  assert.doesNotMatch(container.textContent, /Choose the folder|Stored encrypted|Use a computer/);
});

test("Back from a replacement restores the finished import, even when both entries have the same address", async (t) => {
  const original = "/?connection_id=invented-source&import_step=file";
  dom.window.history.replaceState(null, "", original);
  t.mock.method(globalThis, "fetch", async () => reply(accepted, accepted));
  const { container, close } = await mount(undefined, {}, { connectionId: "invented-source" });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  assert.match(container.textContent, /Import finished/);
  await click(container, "Import a newer file");
  assert.equal(dom.window.location.search, new URL(original, dom.window.location.href).search);
  assert.ok(container.querySelector("#connection-upload-file"));
  async function move(direction: "back" | "forward") {
    await act(async () => {
      const moved = new Promise<void>(resolve => dom.window.addEventListener("popstate", () => resolve(), { once: true }));
      dom.window.history[direction]();
      await moved;
    });
  }
  await move("back");
  assert.match(container.textContent, /Import finished. 1 record saved/);
  assert.equal(container.querySelector("#connection-upload-file"), null);
  await move("forward");
  assert.ok(container.querySelector("#connection-upload-file"));
});

test("stopping keeps the acknowledged bytes and deleting requires a separate confirmation", async (t) => {
  const requests: string[] = [];
  const saved = { ...accepted, state: "uploading", run_id: null, files: [{
    path: "backup.db", size: 8, offset: 3, sha256: "missing-on-purpose",
  }] };
  let receipt: typeof saved | null = null;
  let started = () => {};
  const sending = new Promise<void>((resolve) => { started = resolve; });
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    requests.push(url);
    if (url.endsWith("/discard")) {
      receipt = null;
      return Response.json({ discarded: true });
    }
    if (url.includes("/chunk?")) {
      started();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }
    if (init?.method === "POST") {
      receipt = saved;
      return Response.json(receipt);
    }
    return reply(receipt);
  });

  const { container, close } = await mount(undefined, {}, { connectionId: "invented-source" });
  t.after(close);
  await chooseFile(container, new File(["12345678"], "backup.db"));
  await act(async () => {
    container.querySelector("form")?.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await sending;
  });
  await click(container, "Stop for now");
  assert.match(container.textContent, /The upload of backup\.db stopped. 3 B of 8 B is saved/);
  assert.ok(requests.every((url) => !url.endsWith("/discard")));
  await click(container, "Delete this upload");
  assert.match(container.textContent, /Delete the 3 B you uploaded/);
  await click(container, "Keep");
  assert.ok(requests.every((url) => !url.endsWith("/discard")));
  await click(container, "Delete this upload");
  await click(container, "Delete");
  assert.ok(requests.some((url) => url.endsWith("/discard")));
  assert.ok(container.querySelector("#connection-upload-file"));
});

test("an oversized directory listing never starts an upload or renders its file names", async (t) => {
  let posts = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") posts++;
    return reply(accepted, accepted);
  });
  const file = new File(["one byte for each attachment"], "do-not-render-this-name");
  const leaf = { kind: "file", name: "do-not-render-this-name", getFile: async () => file };
  Object.defineProperty(dom.window, "showDirectoryPicker", { configurable: true, value: async () => ({
    name: "Assets", async *values() {
      for (let i = 0; i < 100_001; i++) yield leaf;
    },
  }) });
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  t.after(async () => {
    await close();
    Reflect.deleteProperty(dom.window, "showDirectoryPicker");
  });
  await click(container, "Choose the folder");
  assert.match(container.textContent, /This folder has 100,001 files/);
  assert.doesNotMatch(container.textContent, /do-not-render-this-name/);
  assert.equal(posts, 0);
});

test("an older setup with one folder method omits the computer action", async (t) => {
  t.mock.method(globalThis, "fetch", async () => reply(accepted, accepted, { folder_reuse: undefined }));
  const { container, close } = await mount(undefined, {
    folder_selection: true,
    acquisition_methods: [{ label: "1. Find the file", detail: "Find the file in Downloads.", help_url: null }],
  }, { connectionId: "invented-source" });
  t.after(close);
  assert.match(container.textContent, /Add the folder that goes with this file/);
  assert.match(container.textContent, /Choose backup.db again, then the folder/);
  assert.ok(![...container.querySelectorAll("button")].some((entry) => entry.textContent === "Use a computer instead"));
  await click(container, "Need help?");
  assert.match(container.textContent, /Find the file in Downloads/);
});

test("Back and Forward move among the import steps while keeping the recovery value in memory only", async (t) => {
  dom.window.history.replaceState(null, "", "/");
  const { container, close } = await mount(undefined, inventedMethods, { fields: [field] });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  await input(container, "upload-detail-recovery", "private-recovery-value");
  await click(container, "Next");
  await click(container, "Next");
  async function navigate(direction: "back" | "forward") {
    await act(async () => {
      await new Promise<void>((resolve) => {
        dom.window.addEventListener("popstate", () => resolve(), { once: true });
        dom.window.history[direction]();
      });
    });
  }
  await navigate("back");
  assert.match(container.textContent, /Prepare the archive/);
  await navigate("back");
  assert.equal(container.querySelector<HTMLInputElement>("#upload-detail-recovery")?.value, "private-recovery-value");
  await navigate("forward");
  assert.match(container.textContent, /Prepare the archive/);
  assert.doesNotMatch(dom.window.location.href + JSON.stringify(dom.window.history.state) + JSON.stringify(dom.window.sessionStorage),
    /private-recovery-value/);
});

test("the file picker is primary until a file is selected, then the title and file name stand on their own", async (t) => {
  const { container, close } = await mount();
  t.after(close);
  const label = container.querySelector('label[for="connection-upload-file"]');
  assert.equal(label?.getAttribute("data-tone"), "filled");
  assert.equal(button(container, "Import").disabled, true);
  await chooseFile(container, new File(["file"], "backup.db"));
  assert.equal(label?.getAttribute("data-tone"), "link");
  assert.equal(button(container, "Import").getAttribute("data-tone"), "filled");
  assert.equal(container.querySelector("h2")?.textContent, "Backup file");
  assert.equal(container.querySelector("strong")?.textContent, "backup.db");
  assert.doesNotMatch(container.querySelector("strong")?.textContent ?? "", /saved|B ·/);
});

test("a returned folder sign-in uses the saved receipt and reports its failed import", async (t) => {
  const folder = { file_count: 1, total_bytes: 9, index: 1, received_bytes: 9 };
  const receipt = { ...accepted, folder, reused_primary: true, state: "ready", run_id: "folder-run", waiting_for_sign_in: true };
  dom.window.history.replaceState(null, "", "/?import_run=folder-run");
  let selected = receipt;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.match(url, /run_id=folder-run/);
    return reply(accepted, accepted, { run_upload: selected });
  });
  let mounted = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  t.after(async () => { await mounted.close(); dom.window.history.replaceState(null, "", "/"); });
  assert.match(mounted.container.textContent, /Your files are uploaded. Invented now needs your sign-in/);
  assert.doesNotMatch(mounted.container.textContent, /Step 4/);
  await mounted.close();
  selected = { ...receipt, state: "retry_needed", waiting_for_sign_in: false };
  mounted = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  assert.match(mounted.container.textContent, /The import stopped before it finished/);
  assert.ok(button(mounted.container, "Try again"));
});

test("a finished folder shows its count and hides only earlier receipts that reused its primary file", async (t) => {
  const copied = { ...accepted, id: "copy", backup_id: accepted.id, reused_primary: true,
    folder: { file_count: 10_000, total_bytes: 100, index: 10_000, received_bytes: 100 } };
  const other = { ...accepted, id: "other", primary_name: "different.db" };
  t.mock.method(globalThis, "fetch", async () => reply(copied, copied, { earlier: [accepted, other] }));
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  t.after(close);
  assert.match(container.textContent, /Import finished. 10,000 files added/);
  assert.match(container.textContent, /Your original files haven’t changed/);
  assert.ok(container.querySelector('[data-tone="filled"][href="/data-sources/invented-source"]'));
  assert.equal(container.querySelector('[aria-label="Remove · backup.db"]'), null);
  assert.ok(container.querySelector('[aria-label="Remove · different.db"]'));
});

test("a reused folder interrupted after publication imports with the saved details", async (t) => {
  const complete = { ...accepted, id: "with-folder", backup_id: accepted.id, reused_primary: true, state: "complete", run_id: null };
  const posted: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted.push(JSON.parse(String(init.body)));
      return Response.json({ upload: { ...complete, state: "ready" }, status: "paused" });
    }
    return reply(complete, accepted, { status: "paused" });
  });
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source", fields: [field] });
  t.after(close);
  assert.equal(container.querySelector("#upload-detail-recovery"), null);
  await click(container, "Import now");
  assert.deepEqual(posted, [{}]);
});

test("a new upload has no import or delete controls while its start request is pending", async (t) => {
  const saved = { ...accepted, state: "ready", run_id: null, finished_at: undefined };
  const staging = { ...saved, state: "uploading", files: [
    { path: "backup.db", size: 4, offset: 4, sha256: "fixture" },
  ] };
  const starting = Promise.withResolvers<void>();
  const startResult = Promise.withResolvers<Response>();
  let upload: unknown = null;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/run")) {
      starting.resolve();
      return startResult.promise;
    }
    if (url.endsWith("/submit")) {
      upload = saved;
      return Response.json({ upload, status: "active" });
    }
    if (init?.method === "POST") return Response.json(staging);
    return reply(upload);
  });
  const { container, close } = await mount(undefined, {}, { connectionId: "invented-source" });
  t.after(close);
  await chooseFile(container, new File(["file"], "backup.db"));
  await act(async () => {
    button(container, "Import").click();
    await starting.promise;
  });
  assert.equal(container.textContent, "Starting the import…");
  assert.equal(container.querySelector("button"), null);
  await act(async () => startResult.resolve(Response.json({ error: { code: "run_already_active" } }, { status: 409 })));
  assert.match(container.textContent, /busy with another sync/);
  assert.equal(button(container, "Import now").disabled, false);
  assert.ok(button(container, "Delete this upload"));
});

test("a timed-out start checks the upload claim before offering a retry", async (t) => {
  const saved = { ...accepted, state: "ready", run_id: null };
  const deadline = new AbortController();
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (duration: number) => duration === 20_000 ? deadline.signal : originalTimeout(duration));
  let receipt: Omit<typeof saved, "run_id"> & { run_id: string | null } = saved;
  let starts = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/run")) {
      starts++;
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }
    return reply(receipt);
  });
  const { container, close } = await mount(undefined, {}, { connectionId: "invented-source" });
  t.after(close);
  await click(container, "Import now");
  assert.equal(container.textContent, "Starting the import…");
  receipt = { ...receipt, run_id: "already-started" };
  await act(async () => deadline.abort(new DOMException("Too long", "TimeoutError")));
  assert.match(container.textContent, /Adding your data/);
  assert.equal(starts, 1);
  assert.equal(container.querySelector("button"), null);
});

test("each unfinished folder has a delete action and earlier files cannot be activated", async (t) => {
  const earlier = { ...accepted, id: "earlier", primary_name: "earlier.db" };
  const folder = { file_count: 2, total_bytes: 5, received_bytes: 1 };
  let upload: unknown;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/discard") && init?.method === "POST") {
      upload = null;
      return Response.json({ discarded: true });
    }
    return reply(upload ?? accepted, accepted, { earlier: [earlier] });
  });
  for (const state of ["uploading", "complete", "invalid"]) {
    upload = { ...accepted, id: "unfinished", folder, state, reused_primary: true, run_id: null };
    const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
    assert.equal(container.querySelector('[aria-label^="Use these again"]'), null, state);
    assert.ok(button(container, "Delete this upload"), state);
    await click(container, "Delete this upload");
    await click(container, "Delete");
    assert.ok(container.querySelector('[aria-label^="Use these again"]'), state);
    await close();
  }
});

test("reading a folder skips isolated vanished files and stops on a run of unreadable files", async () => {
  function folder(errors: readonly (string | null)[]) {
    return { name: "Assets", kind: "directory" as const, async *values() {
      for (const [index, error] of errors.entries()) yield { name: index + ".txt", kind: "file" as const, async getFile() {
        if (error) throw new DOMException("File unavailable", error);
        return new File(["same"], index + ".txt");
      } };
    } };
  }
  const signal = new AbortController().signal;
  const listed = await listImportFolder(folder(["NotFoundError", null, "NotReadableError", null]), signal, () => {});
  assert.deepEqual(listed.files.map(entry => entry.path), ["Assets/1.txt", "Assets/3.txt"]);
  assert.equal(listed.unreadable, 2);
  await assert.rejects(listImportFolder(folder(["NotFoundError", "NotReadableError", "NotFoundError"]), signal, () => {}), /couldn’t read the folder/);
});

test("a folder continues without a member above the server's limit", async (t) => {
  Object.defineProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: true });
  t.after(() => Reflect.deleteProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory"));
  const receipt = { ...accepted, id: "media", state: "uploading", reused_primary: true,
    oversized_files: 1, skipped_files: 1,
    folder: { file_count: 1, manifest_index: 0, total_bytes: 4, received_bytes: 0, index: 0, offset: 0 } };
  const finished = { ...receipt, state: "opened", folder: { ...receipt.folder, manifest_index: 1, index: 1, received_bytes: 4 } };
  let sent: unknown;
  let saved = false;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/submit")) { saved = true; return Response.json({ upload: finished, status: "paused" }); }
    if (url.includes("part=manifest")) {
      assert.deepEqual(JSON.parse(String(init?.body)).map((file: { path: string }) => file.path), ["Media/small.jpg"]);
      return Response.json({ ...receipt, folder: { ...receipt.folder, manifest_index: 1 } });
    }
    if (url.includes("part=folder")) return Response.json({ ...finished, state: "uploading" });
    if (init?.method === "POST") { sent = JSON.parse(String(init.body)); return Response.json(receipt); }
    return saved ? reply(finished, finished) : reply(accepted, accepted);
  });
  const { container, close } = await mount(undefined, { ...inventedMethods, max_file_bytes: 4 }, { connectionId: "invented-source" });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  const picker = container.querySelector<HTMLInputElement>("#connection-upload-folder")!;
  await act(async () => picker.click());
  const files = [new File(["file"], "small.jpg"), new File(["too large"], "large.jpg")];
  for (const file of files) Object.defineProperty(file, "webkitRelativePath", { value: "Media/" + file.name });
  Object.defineProperty(files[1]!, "arrayBuffer", { value: () => assert.fail("A large member should not be read") });
  Object.defineProperty(picker, "files", { configurable: true, value: files });
  await act(async () => picker.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
  assert.deepEqual(sent, { layout: "folder", reuse_primary: true, reuse_from: accepted.id, file_count: 1, total_bytes: 4, oversized_count: 1 });
  assert.match(container.textContent, /1 file wasn’t added\. It is larger than 4 B, the most your server accepts\./);
  assert.ok(button(container, "Choose the folder again"));
});

test("the browser leaves out only an unfinished member when it reopens a folder", async (t) => {
  Object.defineProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: true });
  t.after(() => Reflect.deleteProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory"));
  const manifest = ["Media/a.jpg", "Media/z.jpg"].map(path => ({
    path, size: 4, sha256: createHash("sha256").update("file").digest("hex"),
  }));
  const receipt = { ...accepted, id: "unfinished", state: "uploading", reused_primary: true,
    folder: { file_count: 2, manifest_index: 2, total_bytes: 8, received_bytes: 6, index: 1, offset: 2 } };
  const omissions: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/omit")) {
      omissions.push(JSON.parse(String(init?.body)));
      return Response.json({ ...receipt, skipped_files: 1, folder: { ...receipt.folder, index: 2, offset: 0, received_bytes: 4, omitted: [1] } });
    }
    if (url.endsWith("/submit")) return Response.json({ upload: { ...receipt, state: "ready" }, status: "paused" });
    if (url.includes("manifest_index=0")) return Response.json(manifest);
    return url.endsWith("/unfinished") ? Response.json(receipt) : reply(receipt, accepted);
  });
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  const picker = container.querySelector<HTMLInputElement>("#connection-upload-folder")!;
  await act(async () => picker.click());
  const changed = new File(["changed"], "a.jpg");
  Object.defineProperty(changed, "webkitRelativePath", { value: "Media/a.jpg" });
  Object.defineProperty(changed, "arrayBuffer", { value: () => assert.fail("An acknowledged member should not be read again") });
  Object.defineProperty(picker, "files", { configurable: true, value: [changed] });
  await act(async () => picker.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
  assert.deepEqual(omissions, [{ page: 0, indexes: [1] }]);
});

test("a browser that loses the remaining folder reads keeps the acknowledged files", async (t) => {
  Object.defineProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: true });
  t.after(() => Reflect.deleteProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory"));
  const manifest = Array.from({ length: 4 }, (_, index) => ({ path: "Media/" + index + ".txt",
    size: 4, sha256: createHash("sha256").update("file").digest("hex") }));
  const receipt = { ...accepted, id: "unfinished", state: "uploading", reused_primary: true,
    folder: { file_count: 4, manifest_index: 4, total_bytes: 16, received_bytes: 4, index: 1, offset: 0 } };
  const writes: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") writes.push(url);
    if (url.includes("manifest_index=0")) return Response.json(manifest);
    return url.endsWith("/unfinished") ? Response.json(receipt) : reply(receipt, accepted);
  });
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  const picker = container.querySelector<HTMLInputElement>("#connection-upload-folder")!;
  await act(async () => picker.click());
  const files = manifest.map(({ path }, index) => {
    const file = new File(["file"], index + ".txt");
    Object.defineProperty(file, "webkitRelativePath", { value: path });
    if (index > 0) Object.defineProperty(file, "slice", {
      value: () => ({ async arrayBuffer() { throw new DOMException("Folder access was lost", "NotReadableError"); } }),
    });
    return file;
  });
  Object.defineProperty(picker, "files", { configurable: true, value: files });
  await act(async () => picker.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
  assert.match(container.textContent, /The browser couldn’t read the folder. Choose it again to go on/);
  assert.match(container.textContent, /4 B of 16 B is saved/);
  assert.deepEqual(writes, []);
  assert.ok(button(container, "Delete this upload"));
});

test("reloading a saved upload with a run claim follows that run without starting one", async (t) => {
  const saved = { ...accepted, state: "ready", run_id: "claimed", finished_at: undefined };
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    requests.push(init?.method ?? "GET");
    return reply(saved);
  });
  const { container, close } = await mount(undefined, {}, { connectionId: "invented-source" });
  t.after(close);
  assert.match(container.textContent, /Adding your data/);
  assert.equal(container.querySelector("button"), null);
  // The saved files, and the run's count of what has arrived. Neither starts anything.
  assert.deepEqual(requests, ["GET", "GET"]);
});

test("Import now remains available after a different sync held the source", async (t) => {
  const ready = { ...accepted, state: "ready", run_id: null };
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/run") && init?.method === "POST") {
      attempts++;
      if (attempts === 1) return Response.json({ error: { code: "run_already_active" } }, { status: 409 });
      return Response.json({ run_id: "fresh-run" });
    }
    return reply(ready);
  });
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  t.after(close);
  await click(container, "Import now");
  assert.match(container.textContent, /busy with another sync/);
  await click(container, "Import now");
  assert.equal(attempts, 2);
});

test("a folder pick sends the backup shown at the tap and refreshes an overlapping import", async (t) => {
  Object.defineProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: true });
  t.after(() => Reflect.deleteProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory"));
  const newer = { ...accepted, id: "published-in-other-tab", primary_name: "new.db" };
  const seen: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      seen.push(JSON.parse(String(init.body)));
      return Response.json({ error: { code: "upload_selection_conflict" } }, { status: 409 });
    }
    return reply(seen.length ? newer : accepted, seen.length ? newer : accepted);
  });
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  await act(async () => container.querySelector<HTMLInputElement>("#connection-upload-folder")!.click());
  const file = new File(["media"], "item.txt");
  Object.defineProperty(file, "webkitRelativePath", { value: "Media/item.txt" });
  await chooseFile(container, file, "connection-upload-folder");
  assert.deepEqual(seen, [{ layout: "folder", reuse_primary: true, reuse_from: accepted.id, file_count: 1, total_bytes: 5 }]);
  assert.match(container.textContent, /The import changed/);
  assert.match(container.textContent, /Imported: new.db/);
});

test("a long native folder wait offers a computer only when the source has those instructions", async (t) => {
  t.mock.method(globalThis, "fetch", async () => reply(accepted, accepted));
  Object.defineProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: true });
  t.after(() => Reflect.deleteProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory"));
  let tick = () => undefined;
  let now = 0;
  t.mock.method(Date, "now", () => now);
  t.mock.method(dom.window, "setInterval", (callback: () => void) => { tick = callback as typeof tick; return 1; });
  const { container, close } = await mount(undefined, { folder_selection: true }, { connectionId: "invented-source" });
  t.after(close);
  await act(async () => container.querySelector<HTMLInputElement>("#connection-upload-folder")!.click());
  now = 40 * 60_000;
  await act(async () => tick());
  assert.match(container.textContent, /40:00 so far/);
  assert.doesNotMatch(container.textContent, /use a computer/i);
});

test("an account name lost on an intermediate reload is asked for on the file step", async (t) => {
  dom.window.history.replaceState(null,"","/?import_step=instructions-0");
  const mounted=await mount("Invented",inventedMethods,{fields:[field]});
  t.after(async()=>{await mounted.close();dom.window.history.replaceState(null,"","/");});
  await click(mounted.container,"Next");
  assert.ok(mounted.container.querySelector("#connection-upload-name"));
  await input(mounted.container,"connection-upload-name","Work again");
  assert.equal(mounted.container.querySelector<HTMLInputElement>("#connection-upload-name")?.value,"Work again");
});

test("a phone with share failure can still copy the computer link", async (t) => {
  t.mock.method(globalThis,"fetch",async()=>reply(accepted,accepted));
  const nav=globalThis.navigator, oldShare=Object.getOwnPropertyDescriptor(nav,"share"), oldClipboard=Object.getOwnPropertyDescriptor(nav,"clipboard");
  const copied:string[]=[];
  Object.defineProperty(nav,"share",{configurable:true,value:async()=>{throw Error("share failed");}});
  Object.defineProperty(nav,"clipboard",{configurable:true,value:{writeText:async(value:string)=>{copied.push(value);}}});
  t.after(()=>{
    if(oldShare)Object.defineProperty(nav,"share",oldShare);else Reflect.deleteProperty(nav,"share");
    if(oldClipboard)Object.defineProperty(nav,"clipboard",oldClipboard);else Reflect.deleteProperty(nav,"clipboard");
  });
  dom.window.history.replaceState(null,"","/?import_step=folder");
  const mounted=await mount(undefined,inventedMethods,{connectionId:"invented-source"});
  t.after(async()=>{await mounted.close();dom.window.history.replaceState(null,"","/");});
  await click(mounted.container,"Use a computer instead");
  await click(mounted.container,"Share the link");
  await click(mounted.container,"Copy the link");
  assert.equal(copied.length,1);
  assert.match(copied[0]!,/connection_id=invented-source&import_step=folder/);
});

test("a connection lost while the files are saved is tried again, with the screen kept on", async (t) => {
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((run: () => void) => realSetTimeout(run, 0)) as typeof setTimeout);
  let locks = 0;
  Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, value: "visible" });
  Object.defineProperty(globalThis.navigator, "wakeLock", { configurable: true, value: {
    request: async () => { locks++; return { release: async () => { locks--; } }; },
  } });
  const sending = { ...accepted, state: "uploading", run_id: null, files: [{ path: "backup.db", size: 4, offset: 0, sha256: "any" }] };
  const ready = { ...sending, state: "ready", files: [{ ...sending.files[0], offset: 4 }] };
  const held: number[] = [];
  let runs = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url.endsWith("/submit")) {
      held.push(locks);
      if (held.length === 1) throw new TypeError("network connection was lost");
      return Response.json({ upload: ready, status: "active" });
    }
    if (url.endsWith("/run")) { runs++; return Response.json({ run_id: "started" }); }
    if (url.includes("/chunk?")) return Response.json({ ...sending, files: ready.files });
    if (init?.method === "POST") return Response.json(sending);
    return reply(held.length > 1 ? ready : null);
  });
  const { container, close } = await mount(undefined, {}, { connectionId: "invented-source" });
  t.after(async () => { await close(); Reflect.deleteProperty(globalThis.navigator, "wakeLock"); Reflect.deleteProperty(dom.window.document, "visibilityState"); });
  await chooseFile(container, new File(["file"], "backup.db"));
  await act(async () => {
    container.querySelector("form")?.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  });
  for (let turn = 0; turn < 1000 && runs === 0; turn++) await act(async () => { await new Promise((resolve) => realSetTimeout(resolve, 1)); });
  assert.deepEqual(held, [1, 1]);
  assert.equal(runs, 1);
  assert.doesNotMatch(container.textContent, /The upload stopped/);
});

const stoppedFolder = { ...accepted, id: "unfinished", state: "uploading", reused_primary: true,
  folder: { file_count: 4, manifest_index: 4, total_bytes: 16, received_bytes: 4, index: 1, offset: 0 } };

test("another folder of the same name leaves nothing out of a stopped upload", async (t) => {
  Object.defineProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory", { configurable: true, value: true });
  t.after(() => Reflect.deleteProperty(dom.window.HTMLInputElement.prototype, "webkitdirectory"));
  const manifest = Array.from({ length: 4 }, (_, index) => ({ path: "Media/" + index + ".txt",
    size: 4, sha256: createHash("sha256").update("file").digest("hex") }));
  const writes: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") writes.push(url);
    if (url.includes("manifest_index=0")) return Response.json(manifest);
    return url.endsWith("/unfinished") ? Response.json(stoppedFolder) : reply(stoppedFolder, accepted);
  });
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  t.after(async () => { await close(); dom.window.history.replaceState(null, "", "/"); });
  const picker = container.querySelector<HTMLInputElement>("#connection-upload-folder")!;
  await act(async () => picker.click());
  const other = new File(["other"], "other.txt");
  Object.defineProperty(other, "webkitRelativePath", { value: "Media/other.txt" });
  Object.defineProperty(picker, "files", { configurable: true, value: [other] });
  await act(async () => picker.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
  assert.deepEqual(writes, []);
  assert.match(container.textContent, /Choose the same folder again to go on\./);
  assert.match(container.textContent, /Files you added to the folder since then aren’t part of this upload/);
});

test("a saved list that can’t be read says so and keeps the folder window on offer", async (t) => {
  Object.defineProperty(dom.window, "showDirectoryPicker", { configurable: true, value: async () => ({
    name: "Media", values() { return assert.fail("The folder should not be read without the saved list"); },
  }) });
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("manifest_index=0")) throw new TypeError("network connection was lost");
    return url.endsWith("/unfinished") ? Response.json(stoppedFolder) : reply(stoppedFolder, accepted);
  });
  const { container, close } = await mount(undefined, inventedMethods, { connectionId: "invented-source" });
  t.after(async () => {
    await close();
    Reflect.deleteProperty(dom.window, "showDirectoryPicker");
    dom.window.history.replaceState(null, "", "/");
  });
  await click(container, "Choose the folder");
  assert.match(container.textContent, /The upload stopped. What is saved stays saved. Try again\./);
  assert.doesNotMatch(container.textContent, /half an hour|whole folder again first|can’t open a folder/);
  assert.ok(button(container, "Choose the folder"));
});
