// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The import form: the name of a second account, and a file that comes with a folder. */

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import type { CredentialFieldSpec } from "../../../sources/add/credential-fields.tsx";
import type { StaticSecretSetup } from "../../../lib/ref-client.ts";
import { readImportStep } from "./import-journey.ts";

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
  connectionId?: string; fields?: readonly CredentialFieldSpec[];
} = {}) {
  const { createRoot } = await import("react-dom/client");
  const { ConnectionFileUploadForm } = await import("./connection-file-upload-form.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <ConnectionFileUploadForm allowSkip askNameFor={askNameFor} connectionId={options.connectionId} connectorId="invented"
      fields={options.fields ?? []} initialStep={readImportStep(new URL(dom.window.location.href).searchParams.get("import_step") ?? undefined)}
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

test("a new import offers the file first even when its source accepts a folder", async (t) => {
  const { container, close } = await mount(undefined, { folder_selection: true });
  t.after(close);
  assert.ok(container.querySelector("#connection-upload-file"));
  assert.equal(container.querySelector("#connection-upload-folder"), null);
  assert.doesNotMatch(container.textContent, /No file chosen|Choose the folder/);
  assert.match(container.textContent, /Choose the file first/);
});

const field: CredentialFieldSpec = {
  autocomplete: null, helpText: "Save the recovery value.", label: "Recovery value", name: "recovery",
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
  assert.match(container.textContent, /0 min so far/);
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
  let mounted = await mount(undefined, inventedMethods, options);
  t.after(async () => { await mounted.close(); dom.window.history.replaceState(null, "", "/"); });
  await click(mounted.container, "Use a computer instead");
  assert.match(mounted.container.textContent, /connection_id=invented-source&import_step=folder/);
  assert.ok(button(mounted.container, "Copy the link"));
  await mounted.close();
  mounted = await mount(undefined, inventedMethods, options);
  assert.match(mounted.container.textContent, /On the computer, open this address/);
  await click(mounted.container, "Back");
  assert.match(dom.window.location.search, /import_step=folder/);
});

test("a waiting sign-in survives reload and the import screen changes once the person signs in", async (t) => {
  const waiting = { ...accepted, state: "ready", waiting_for_sign_in: true, run_id: "fixture-sign-in" };
  let seen = waiting;
  let refresh: () => void = () => undefined;
  t.mock.method(dom.window, "setInterval", (callback: () => void) => { refresh = callback; return 1; });
  t.mock.method(globalThis, "fetch", async () => reply(seen));
  const options = { connectionId: "invented-source", fields: [field] };
  let mounted = await mount(undefined, inventedMethods, options);
  t.after(() => mounted.close());
  assert.match(mounted.container.textContent, /Sign in to Invented/);
  assert.equal(mounted.container.querySelector("a[href*='fixture-sign-in']")?.getAttribute("href"), "/sync-history/fixture-sign-in/stream");
  await mounted.close();
  mounted = await mount(undefined, inventedMethods, options);
  assert.match(mounted.container.textContent, /Sign in to Invented/);
  seen = { ...waiting, waiting_for_sign_in: false };
  await act(async () => refresh());
  assert.match(mounted.container.textContent, /Adding your data/);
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
  assert.match(container.textContent, /The upload stopped. 3 B of 8 B is saved/);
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
