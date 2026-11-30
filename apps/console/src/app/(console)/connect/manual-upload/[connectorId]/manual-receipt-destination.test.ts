// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { act } from "react";
import { JSDOM } from "jsdom";

type Receipt = { status: "staged" | "duplicate"; connectionId: string };
async function importFiles(receipts: Receipt[], chooseExisting: boolean) {
  const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>", { url: "https://console.example/connect/manual-upload/archive" });
  const location = { origin: "https://console.example", pathname: "/connect/manual-upload/archive", search: "", href: "" };
  const window = new Proxy(dom.window, { get(target, key) { return key === "location" ? location : Reflect.get(target, key, target); } });
  Object.assign(globalThis, { React, window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, HTMLSelectElement: dom.window.HTMLSelectElement, HTMLButtonElement: dom.window.HTMLButtonElement, FormData: dom.window.FormData, IS_REACT_ACT_ENVIRONMENT: true });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  const original = { fetch: globalThis.fetch, XMLHttpRequest: globalThis.XMLHttpRequest };
  const uploads: URL[] = [];
  const runs: string[] = [];
  function artifact(index: number) {
    const receipt = receipts[index]!;
    return { object: "manual_upload_artifact", artifact_id: `artifact-${index}`, connector_id: "archive", connection_id: receipt.connectionId, status: receipt.status, file_name: `export-${index}.zip`, next_step: { kind: receipt.status === "staged" ? "run_connection" : "show_status", url: "" } };
  }
  Object.assign(globalThis, {
    XMLHttpRequest: class {
      upload = {};
      status = 200;
      responseText = "";
      onload?: () => void;
      open(_method: string, url: string) { uploads.push(new URL(url)); }
      setRequestHeader() {}
      send() { this.responseText = JSON.stringify(artifact(uploads.length - 1)); this.onload?.(); }
    },
    fetch: async (input: string | URL | Request, options?: RequestInit) => {
      const url = String(input);
      if (url.includes("/manual-upload/artifacts/")) return new Response(JSON.stringify(artifact(Number(url.split("artifact-")[1]))));
      assert.equal(options?.method, "POST");
      assert.match(url, /\/connections\/[^/]+\/run$/);
      runs.push(url);
      return new Response(JSON.stringify({ run_id: "run-1" }));
    },
  });
  const { createRoot } = await import("react-dom/client");
  const { ManualUploadForm } = await import("./manual-upload-form.tsx");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(React.createElement(ManualUploadForm, { existingSources: [{ connection_id: "account-1", display_name: "Personal archive", detail: "Personal" }], name: "Archive", setup: { connector_id: "archive", display_name: "Archive", accepted_file_extensions: [".zip"], accepted_file_names: [], validation_expectations: [] } })));
    if (chooseExisting) await act(async () => container.querySelector<HTMLInputElement>('input[name="source_target"][value="existing"]')!.click());
    Object.defineProperty(container.querySelector('input[type="file"]')!, "files", { value: receipts.map((_, index) => new dom.window.File(["archive"], `export-${index}.zip`)) });
    await act(async () => container.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    return { uploads, runs, href: location.href, failed: Boolean(container.querySelector('[role="alert"]')) };
  } finally { await act(async () => root.unmount()); Object.assign(globalThis, original); dom.window.close(); }
}

for (const status of ["staged", "duplicate"] as const) {
  for (const fileCount of [1, 2]) {
    test(`a ${status} receipt cannot change the chosen source across ${fileCount} file(s)`, async () => {
      const receipts: Receipt[] = fileCount === 1 ? [] : [{ status: "staged", connectionId: "account-1" }];
      receipts.push({ status, connectionId: "another-account" });
      const result = await importFiles(receipts, true);
      assert.equal(result.runs.length, 0, "an unchosen source must never be run");
      assert.equal(result.href, "", "an unchosen receipt must not produce a success destination");
      assert.equal(result.failed, true, "a mismatched receipt must show the existing import failure state");
      assert.ok(result.uploads.every(url => url.searchParams.get("connection_id") === "account-1"));
    });
  }
}
for (const fileCount of [1, 3]) {
  test(`the sole existing source stays the destination from staging to run for ${fileCount} file(s)`, async () => {
    const result = await importFiles(Array.from({ length: fileCount }, () => ({ status: "staged", connectionId: "account-1" })), true);
    assert.equal(result.uploads.length, fileCount);
    assert.ok(result.uploads.every(url => url.searchParams.get("connection_id") === "account-1"));
    assert.deepEqual(result.runs, ["/_ref/connections/account-1/run"]);
    assert.equal(result.href, "/connect/status/account-1?run_id=run-1");
  });
}
test("a duplicate from an existing account never becomes the destination of a separate source", async () => {
  const result = await importFiles([{ status: "duplicate", connectionId: "account-1" }, { status: "staged", connectionId: "new-source" }, { status: "staged", connectionId: "new-source" }], false);
  assert.deepEqual(result.uploads.map(url => url.searchParams.get("connection_id")), [null, null, "new-source"]);
  assert.deepEqual(result.runs, ["/_ref/connections/new-source/run"]);
  assert.equal(result.href, "/connect/status/new-source?run_id=run-1");
});
test("a separate source with only duplicate files adds nothing and shows why", async () => {
  const result = await importFiles([{ status: "duplicate", connectionId: "account-1" }, { status: "duplicate", connectionId: "account-1" }], false);
  assert.equal(result.runs.length, 0);
  assert.equal(result.href, "", "the existing account must not be opened as if the new source had been created");
  assert.equal(result.failed, true);
});
test("several new files keep the first new receipt's source from staging through the run", async () => {
  const result = await importFiles([{ status: "staged", connectionId: "new-source" }, { status: "staged", connectionId: "new-source" }], false);
  assert.deepEqual(result.uploads.map(url => url.searchParams.get("connection_id")), [null, "new-source"]);
  assert.deepEqual(result.runs, ["/_ref/connections/new-source/run"]);
});
