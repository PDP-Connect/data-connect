// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { act } from "react";
import { JSDOM } from "jsdom";

type Receipt = { status: "staged" | "duplicate"; connectionId: string; alreadyImported?: boolean };
async function importFiles(receipts: Receipt[], chooseExisting: boolean) {
  const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>", {
    url: "https://console.example/connect/manual-upload/archive",
  });
  const location = {
    origin: "https://console.example",
    pathname: "/connect/manual-upload/archive",
    search: "",
    href: "",
  };
  const window = new Proxy(dom.window, {
    get(target, key) {
      return key === "location" ? location : Reflect.get(target, key, target);
    },
  });
  Object.assign(globalThis, {
    React,
    window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    FormData: dom.window.FormData,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  const original = { fetch: globalThis.fetch, XMLHttpRequest: globalThis.XMLHttpRequest };
  const uploads: URL[] = [];
  const runs: { url: string; body: unknown }[] = [];
  function artifact(index: number) {
    const receipt = receipts[index]!;
    return {
      object: "manual_upload_artifact",
      artifact_id: `artifact-${index}`,
      batch_id: "ab-single",
      connector_id: "archive",
      connection_id: receipt.connectionId,
      status: receipt.status,
      error: receipt.alreadyImported ? { code: "import_file_duplicate", already_imported: true } : null,
      file_name: `export-${index}.zip`,
      next_step: { kind: receipt.status === "staged" ? "run_connection" : "show_status", url: "" },
    };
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
      if (url.includes("/manual-upload/artifacts/"))
        return new Response(JSON.stringify(artifact(Number(url.split("artifact-")[1]))));
      assert.equal(options?.method, "POST");
      assert.match(url, /\/connections\/[^/]+\/run$/);
      runs.push({ url, body: JSON.parse(String(options?.body)) });
      return new Response(JSON.stringify({ run_id: "run-1" }));
    },
  });
  const { createRoot } = await import("react-dom/client");
  const { ManualUploadForm } = await import("./manual-upload-form.tsx");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        React.createElement(ManualUploadForm, {
          existingSources: [{ connection_id: "account-1", display_name: "Personal archive", detail: "Personal" }],
          name: "Archive",
          setup: {
            connector_id: "archive",
            display_name: "Archive",
            accepted_file_extensions: [".zip"],
            accepted_file_names: [],
            validation_expectations: [],
          },
        })
      )
    );
    if (chooseExisting)
      await act(async () =>
        container.querySelector<HTMLInputElement>('input[name="source_target"][value="existing"]')!.click()
      );
    Object.defineProperty(container.querySelector('input[type="file"]')!, "files", {
      value: receipts.map((_, index) => new dom.window.File(["archive"], `export-${index}.zip`)),
    });
    await act(async () =>
      container
        .querySelector("form")!
        .dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }))
    );
    return {
      uploads, runs, href: location.href, failed: Boolean(container.querySelector('[role="alert"]')),
      text: container.textContent,
      recordsHref: container.querySelector('a[href^="/explore"]')?.getAttribute("href"),
      multiple: container.querySelector<HTMLInputElement>('input[type="file"]')?.multiple,
    };
  } finally {
    await act(async () => root.unmount());
    Object.assign(globalThis, original);
    dom.window.close();
  }
}

for (const status of ["staged", "duplicate"] as const) {
  test(`a ${status} receipt cannot run an unchosen source`, async () => {
    const result = await importFiles([{ status, connectionId: "another-account" }], true);
    assert.equal(result.runs.length, 0);
    assert.equal(result.href, "");
    assert.equal(result.failed, true);
    assert.equal(result.uploads[0]?.searchParams.get("connection_id"), "account-1");
  });
}
test("an imported receipt cannot link to an unchosen source", async () => {
  const result = await importFiles([{ status: "duplicate", connectionId: "another-account", alreadyImported: true }], true);
  assert.equal(result.failed, true);
  assert.equal(result.recordsHref, undefined);
  assert.equal(result.runs.length, 0);
});

test("the selected source stays the destination from staging to run", async () => {
  const result = await importFiles([{ status: "staged", connectionId: "account-1" }], true);
  assert.equal(result.uploads.length, 1);
  assert.equal(result.uploads[0]?.searchParams.get("connection_id"), "account-1");
  assert.deepEqual(result.runs, [{ url: "/_ref/connections/account-1/run", body: {
    run_admission: "setup", import_set_id: "ab-single",
  } }]);
  assert.equal(result.href, "/connect/status/account-1?run_id=run-1");
});

test("a repeat still in progress cannot open another source as a new import", async () => {
  const result = await importFiles([{ status: "duplicate", connectionId: "account-1" }], false);
  assert.equal(result.runs.length, 0);
  assert.equal(result.href, "");
  assert.equal(result.recordsHref, undefined);
  assert.equal(result.failed, true);
});

test("creating a separate source cannot show a previous source receipt", async () => {
  const result = await importFiles([{ status: "duplicate", connectionId: "account-1", alreadyImported: true }], false);
  assert.equal(result.failed, true);
  assert.equal(result.recordsHref, undefined);
  assert.equal(result.runs.length, 0);
});

test("a confirmed repeat links to existing records without starting a run", async () => {
  const result = await importFiles([{ status: "duplicate", connectionId: "account-1", alreadyImported: true }], true);
  assert.equal(result.runs.length, 0);
  assert.match(result.text ?? "", /already imported/i);
  assert.match(result.text ?? "", /Nothing new was added/);
  assert.equal(result.recordsHref, "/explore?connection=account-1");
  assert.doesNotMatch(result.text ?? "", /Copied|Import complete/);
});

test("the picker and submit handler accept one export at a time", async () => {
  const receipt = { status: "staged", connectionId: "account-1" } as const;
  const result = await importFiles([receipt, receipt], true);
  assert.equal(result.multiple, false);
  assert.equal(result.uploads.length, 0);
  assert.match(result.text ?? "", /Archive takes one export file at a time/);
});
