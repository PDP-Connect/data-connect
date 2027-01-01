// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { act } from "react";
import { JSDOM } from "jsdom";
const INTERNAL_FILE_CHECK_TEXT = /strava_account_export_csv|\bvalid\b|2026-11-24/;

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
Object.assign(globalThis, {
  React,
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  HTMLSelectElement: dom.window.HTMLSelectElement,
  FormData: dom.window.FormData,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });

test("a rejected file creates no import or receipt and explains the retained copy", async () => {
  const { createRoot } = await import("react-dom/client");
  const { ManualUploadForm } = await import("./manual-upload-form.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  let requests = 0;
  const original = globalThis.XMLHttpRequest;
  Object.assign(globalThis, {
    XMLHttpRequest: class {
      constructor() {
        requests++;
        throw new Error("Rejected files must never upload");
      }
    },
  });
  try {
    await act(async () =>
      root.render(
        React.createElement(ManualUploadForm, {
          name: "Archive",
          existingSources: [],
          setup: {
            connector_id: "archive",
            display_name: "Archive",
            accepted_file_extensions: [".zip"],
            accepted_file_names: [],
            validation_expectations: ["Valid archive"],
          },
        }),
      ),
    );
    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    assert.ok(input);
    Object.defineProperty(input, "files", { value: [new dom.window.File(["bad"], "wrong.txt")] });
    await act(async () =>
      container
        .querySelector("form")!
        .dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })),
    );
    assert.equal(requests, 0);
    const refused = container.querySelector('[role="alert"]');
    assert.ok(refused);
    // The data source's own declared upload label says what was expected; the chosen name sits above the picker.
    assert.match(refused.textContent ?? "", /This isn’t an Archive export\./);
    assert.match(refused.textContent ?? "", /You chose: wrong\.txt/);
    assert.doesNotMatch(refused.textContent ?? "", /import_file|names or file types/);
    assert.ok(refused.compareDocumentPosition(container.querySelector("#manual-upload-file")!) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING, "above the picker");
    assert.equal(container.querySelector('label[for="manual-upload-file"][data-tone="filled"]')?.textContent, "Choose a different file");
    assert.equal(container.querySelector('button[value="import"]'), null);
    assert.equal(container.querySelector('[data-testid="manual-upload-preview"]'), null);
    assert.equal(container.querySelector('a[href*="/connect/status/"]'), null);
  } finally {
    Object.assign(globalThis, { XMLHttpRequest: original });
    await act(async () => root.unmount());
    container.remove();
  }
});

test("server file errors explain the reason and a successful check shows plain file facts", async () => {
  const { createRoot } = await import("react-dom/client");
  const { ManualUploadForm } = await import("./manual-upload-form.tsx");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const original = globalThis.XMLHttpRequest;
  let code: string | null = "import_file_unsupported";
  let contentsChecked = true;
  Object.assign(globalThis, {
    XMLHttpRequest: class {
      upload = {};
      onload?: () => void;
      status = 0;
      responseText = "";
      open() { return undefined; }
      setRequestHeader() { return undefined; }
      send(file: File) {
        this.status = code ? 400 : 200;
        this.responseText = JSON.stringify(code
          ? { error: { code, message: "Raw server text from /private/path" } }
          : {
            next_step: { kind: "confirm_import" },
            uploaded_file_name: file.name,
            validation: contentsChecked ? {
              date_range: { start: "2026-11-24T14:00:00Z" },
              detected_format: "strava_account_export_csv",
              estimated_records: 2,
              status: "valid",
            } : null,
          });
        this.onload?.();
      }
    },
  });
  try {
    await act(async () =>
      root.render(
        React.createElement(ManualUploadForm, {
          fileLabel: "Strava account export",
          name: "Strava",
          existingSources: [],
          setup: {
            connector_id: "strava",
            display_name: "Strava",
            accepted_file_extensions: [".csv"],
            accepted_file_names: [],
            validation_expectations: ["Activity export"],
          },
        }),
      ),
    );
    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    const preview = container.querySelector<HTMLButtonElement>('button[value="preview"]');
    assert.ok(input && preview);
    Object.defineProperty(input, "files", { configurable: true, value: [new dom.window.File(["sample"], "activities.csv")] });
    await act(async () => {
      input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.equal(container.querySelector('[data-testid="file-picker-names"]')?.textContent, "activities.csv");
    await act(async () => {
      preview.form?.dispatchEvent(new dom.window.SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: preview }));
      await Promise.resolve();
    });
    const alert = container.querySelector('[role="alert"]');
    // The label is the one the page passes from the data source's declaration, not a made-up "<name> export".
    assert.ok(alert?.textContent?.includes("This isn’t a Strava account export."));
    assert.ok(alert?.textContent?.includes("You chose: activities.csv"));
    assert.equal((container.textContent ?? "").split("activities.csv").length - 1, 1);
    assert.ok(!alert?.textContent?.includes("doesn’t match the format"));
    assert.ok(!alert?.textContent?.includes("import_file_unsupported"));
    assert.ok(!alert?.textContent?.includes("/private/path"));

    assert.equal(container.querySelector('button[value="import"]'), null);
    assert.equal(container.querySelector('button[value="preview"]'), null);

    code = null;
    const replacementName = "Review <sample>.csv";
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new dom.window.File(["replacement"], replacementName)],
    });
    await act(async () => {
      await Promise.resolve(input.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
    });
    assert.equal(container.querySelector('[role="alert"]'), null);
    const names = container.querySelector('[data-testid="file-picker-names"]');
    assert.equal(names?.textContent, replacementName);
    assert.equal(names?.querySelector("sample"), null);
    const checkReplacement = container.querySelector<HTMLButtonElement>('button[value="preview"]');
    assert.ok(checkReplacement);
    await act(async () => {
      checkReplacement.form?.dispatchEvent(new dom.window.SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: checkReplacement }));
      await Promise.resolve();
    });
    const result = container.querySelector('[data-testid="manual-upload-preview"]')?.textContent ?? "";
    assert.ok(result.includes(replacementName));
    assert.ok(result.includes("Strava account export"));
    assert.ok(result.includes("Ready to import"));
    assert.ok(!result.includes("Activity CSV"));
    assert.ok(result.includes("2 records"));
    assert.doesNotMatch(result, INTERNAL_FILE_CHECK_TEXT);
    assert.equal(container.querySelector('button[value="preview"]'), null);
    assert.equal(container.querySelector('button[value="import"]')?.textContent, "Import");

    await act(async () => {
      await Promise.resolve(input.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
    });
    assert.equal(container.querySelector('[data-testid="manual-upload-preview"]'), null);

    // This server has no check of the data source's own, so nothing has read the contents.
    contentsChecked = false;
    const checkUnread = container.querySelector<HTMLButtonElement>('button[value="preview"]');
    assert.ok(checkUnread);
    await act(async () => {
      checkUnread.form?.dispatchEvent(new dom.window.SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: checkUnread }));
      await Promise.resolve();
    });
    const unread = container.querySelector('[data-testid="manual-upload-preview"]')?.textContent ?? "";
    assert.ok(!unread.includes("Ready to import"));
    assert.ok(unread.includes("Contents not checked"));
    assert.ok(unread.includes("Expected: Strava account export. DataConnect reads what is in the file when you import it."));
    await act(async () => {
      await Promise.resolve(input.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
    });

    code = "import_file_empty";
    const checkEmpty = container.querySelector<HTMLButtonElement>('button[value="preview"]');
    assert.ok(checkEmpty);
    await act(async () => {
      checkEmpty.form?.dispatchEvent(new dom.window.SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: checkEmpty }));
      await Promise.resolve();
    });
    const emptyAlert = container.querySelector('[role="alert"]');
    assert.ok(emptyAlert);
    assert.ok(emptyAlert.textContent?.includes("No records were found in this file."));
    assert.ok(!emptyAlert.textContent?.includes(replacementName));
    assert.equal(container.querySelector('[data-testid="file-picker-names"]')?.textContent, replacementName);
  } finally {
    Object.assign(globalThis, { XMLHttpRequest: original });
    await act(async () => root.unmount());
    container.remove();
    dom.window.close();
  }
});

// Sweep D row 66: Import and Check stay greyed until a file is chosen, and say so beside them.
test("Import and Check the file are greyed until a file is chosen, with the reason beside them", async () => {
  const { createRoot } = await import("react-dom/client");
  const { ManualUploadForm } = await import("./manual-upload-form.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        React.createElement(ManualUploadForm, {
          name: "Strava",
          existingSources: [],
          setup: {
            connector_id: "strava",
            display_name: "Strava",
            accepted_file_extensions: [".csv"],
            accepted_file_names: [],
            validation_expectations: ["Activity export"],
          },
        }),
      ),
    );
    const importButton = () => container.querySelector<HTMLButtonElement>('button[value="import"]')!;
    const checkButton = () => container.querySelector<HTMLButtonElement>('button[value="preview"]')!;
    assert.equal(importButton().disabled, true);
    assert.equal(checkButton().disabled, true);
    const reasonId = importButton().getAttribute("aria-describedby");
    assert.ok(reasonId, "Import points at its reason");
    assert.equal(checkButton().getAttribute("aria-describedby"), reasonId);
    const reason = dom.window.document.getElementById(reasonId);
    assert.equal(reason?.textContent, "Choose a file first.");

    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [new dom.window.File(["sample"], "activities.csv")] });
    await act(async () => input.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
    assert.equal(importButton().disabled, false);
    assert.equal(checkButton().disabled, false);
    assert.equal(importButton().getAttribute("aria-describedby"), null);
    assert.doesNotMatch(container.textContent ?? "", /Choose a file first/);

    Object.defineProperty(input, "files", { configurable: true, value: [] });
    await act(async () => input.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
    assert.equal(importButton().disabled, true, "clearing the choice greys Import again");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

/** A fake XMLHttpRequest that answers from a queue: "drop" loses the connection, "hold" waits until released, anything
 *  else is a status and a body. Every request is recorded with its address and the File it carried. */
function scriptedRequests() {
  const sent: { url: string; file: File }[] = [];
  const replies: ("drop" | "hold" | { status: number; body: unknown })[] = [];
  let release: (() => void) | null = null;
  class FakeRequest {
    upload = {};
    onload?: () => void;
    onerror?: () => void;
    onloadend?: () => void;
    status = 0;
    responseText = "";
    url = "";
    withCredentials = false;
    open(_method: string, url: string) { this.url = url; }
    setRequestHeader() { return undefined; }
    send(file: File) {
      sent.push({ file, url: this.url });
      const reply = replies.shift() ?? { body: {}, status: 500 };
      const answer = (status: number, body: unknown) => {
        this.status = status;
        this.responseText = JSON.stringify(body);
        this.onload?.();
        this.onloadend?.();
      };
      if (reply === "drop") { this.onerror?.(); this.onloadend?.(); return; }
      if (reply === "hold") {
        release = () => answer(200, { next_step: { kind: "confirm_import" }, uploaded_file_name: file.name, validation: { estimated_records: 2 } });
        return;
      }
      answer(reply.status, reply.body);
    }
  }
  return { FakeRequest, release: () => release?.(), replies, sent };
}

async function renderCheckForm() {
  const { createRoot } = await import("react-dom/client");
  const { ManualUploadForm } = await import("./manual-upload-form.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      React.createElement(ManualUploadForm, {
        fileLabel: "Strava account export",
        name: "Strava",
        existingSources: [{ connection_id: "fixture-connection-1", detail: "", display_name: "My runs" }],
        setup: {
          connector_id: "strava",
          display_name: "Strava",
          accepted_file_extensions: [".csv"],
          accepted_file_names: [],
          validation_expectations: ["Activity export"],
        },
        targetConnectionId: "fixture-connection-1",
      }),
    ),
  );
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const choose = async (name: string) => {
    Object.defineProperty(input, "files", { configurable: true, value: [new dom.window.File(["sample"], name)] });
    await act(async () => { input.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
    return input.files![0]!;
  };
  const check = () => {
    const button = container.querySelector<HTMLButtonElement>('button[value="preview"]')!;
    button.form?.dispatchEvent(new dom.window.SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button }));
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const alertText = () => container.querySelector('[role="alert"]')?.textContent ?? "";
  const done = async () => { await act(async () => root.unmount()); container.remove(); };
  return { alertText, check, choose, container, done, settle };
}

test("a lost check keeps the chosen file and checks the same file again only when asked", async () => {
  const original = globalThis.XMLHttpRequest;
  const fake = scriptedRequests();
  Object.assign(globalThis, { XMLHttpRequest: fake.FakeRequest });
  const form = await renderCheckForm();
  try {
    const file = await form.choose("activities.csv");
    fake.replies.push("drop");
    await act(async () => { form.check(); await form.settle(); });
    assert.match(form.alertText(), /The file check could not finish\./);
    assert.doesNotMatch(form.alertText(), /could not be imported|Choose a different file/);
    assert.equal(form.container.querySelector('[data-testid="file-picker-names"]')?.textContent, "activities.csv");
    assert.equal(form.container.querySelector('button[value="preview"]')?.textContent, "Check the file again");
    assert.ok(form.container.querySelector('button[value="import"]'), "Import is still offered");
    assert.equal(fake.sent.length, 1, "nothing was sent again by itself");

    // Two presses in the same moment while the second check is open send one request.
    fake.replies.push("hold");
    await act(async () => { form.check(); form.check(); await form.settle(); });
    await act(async () => { form.check(); await form.settle(); });
    assert.equal(fake.sent.length, 2);
    await act(async () => { fake.release(); await form.settle(); });

    assert.equal(form.alertText(), "");
    const result = form.container.querySelector('[data-testid="manual-upload-preview"]')?.textContent ?? "";
    assert.match(result, /activities\.csv/);
    assert.match(result, /Ready to import/);
    assert.match(result, /2 records/);
    assert.equal(fake.sent[0]!.file, file);
    assert.equal(fake.sent[1]!.file, file);
    for (const { url } of fake.sent) {
      assert.match(url, /\/manual-upload-validation-preview\?/);
      assert.equal(new URL(url).searchParams.get("connection_id"), "fixture-connection-1");
    }
    assert.ok(fake.sent.every(({ url }) => !url.includes("manual-upload-staged-artifact")), "no import was sent");
  } finally {
    Object.assign(globalThis, { XMLHttpRequest: original });
    await form.done();
  }
});

test("a service that is down for now is a check that could not finish; a definite refusal still names the file", async () => {
  const original = globalThis.XMLHttpRequest;
  const fake = scriptedRequests();
  Object.assign(globalThis, { XMLHttpRequest: fake.FakeRequest });
  const form = await renderCheckForm();
  try {
    await form.choose("activities.csv");
    fake.replies.push({ body: { error: { code: "service_unavailable", message: "private service message" } }, status: 503 });
    await act(async () => { form.check(); await form.settle(); });
    assert.match(form.alertText(), /The file check could not finish\./);
    assert.doesNotMatch(form.alertText(), /private|service_unavailable/);

    // Another file clears the old error.
    await form.choose("other.csv");
    assert.equal(form.alertText(), "");

    // A refusal of the file itself keeps its own words and asks for a different file.
    fake.replies.push({ body: { error: { code: "import_file_unsupported" } }, status: 400 });
    await act(async () => { form.check(); await form.settle(); });
    assert.match(form.alertText(), /This isn’t a Strava account export\./);
    assert.doesNotMatch(form.alertText(), /could not finish/);
    assert.equal(form.container.querySelector('button[value="preview"]'), null);
    assert.equal(form.container.querySelector('label[for="manual-upload-file"][data-tone="filled"]')?.textContent, "Choose a different file");

    // A failure that is not temporary keeps the existing words, not the interrupted ones.
    await form.choose("third.csv");
    fake.replies.push({ body: { error: { code: "internal" } }, status: 500 });
    await act(async () => { form.check(); await form.settle(); });
    assert.match(form.alertText(), /The file could not be imported\./);
    assert.doesNotMatch(form.alertText(), /could not finish/);
    assert.equal(fake.sent.length, 3);
  } finally {
    Object.assign(globalThis, { XMLHttpRequest: original });
    await form.done();
  }
});

test("the file input is described by the accepted files and size shown beside it", async () => {
  const { createRoot } = await import("react-dom/client");
  const { ManualUploadForm } = await import("./manual-upload-form.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        React.createElement(ManualUploadForm, {
          name: "Strava",
          existingSources: [],
          setup: {
            connector_id: "strava",
            display_name: "Strava",
            accepted_file_extensions: [".csv"],
            accepted_file_names: [],
            max_file_bytes: 5 * 1024 * 1024,
            validation_expectations: ["Activity export"],
          },
        }),
      ),
    );
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const describedBy = input.getAttribute("aria-describedby");
    assert.ok(describedBy, "the real input names its guidance");
    const help = dom.window.document.getElementById(describedBy);
    const accepted = container.querySelector('[data-testid="accepted-files"]');
    assert.ok(help && accepted && help.contains(accepted), "the description is the visible help under the picker");
    assert.match(help.textContent ?? "", /\.csv/);
    assert.match(help.textContent ?? "", /5 MB/);
    assert.ok(container.querySelector('label[for="manual-upload-file"][data-tone="outlined"]'), "the button is still the input's label");
    input.focus();
    assert.equal(dom.window.document.activeElement, input, "the keyboard still reaches the real input");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("a terminal interrupted import offers the same file again, only when asked", async () => {
  const original = globalThis.XMLHttpRequest;
  const originalFetch = globalThis.fetch;
  const fake = scriptedRequests();
  let reads = 0;
  Object.assign(globalThis, {
    XMLHttpRequest: fake.FakeRequest,
    fetch: async () => new Response(JSON.stringify(++reads === 1
      ? { status: "failed", error: { code: "manual_upload_interrupted" } }
      : { status: "duplicate", connection_id: "fixture-connection-1", error: { already_imported: true } })),
  });
  const form = await renderCheckForm();
  try {
    const file = await form.choose("activities.csv");
    const submit = () => {
      const button = form.container.querySelector<HTMLButtonElement>('button[value="import"]')!;
      assert.ok(button && !button.disabled);
      button.form?.dispatchEvent(new dom.window.SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: button }));
    };
    fake.replies.push({ status: 202, body: { artifact_id: "first" } });
    await act(async () => { submit(); await form.settle(); });
    assert.match(form.alertText(), /The import was interrupted/);
    assert.equal(form.container.querySelector('[data-testid="file-picker-names"]')?.textContent, "activities.csv");
    assert.equal(fake.sent.length, 1);
    fake.replies.push({ status: 202, body: { artifact_id: "second" } });
    await act(async () => { submit(); await form.settle(); });
    assert.equal(fake.sent.length, 2);
    assert.equal(fake.sent[0]!.file, file);
    assert.equal(fake.sent[1]!.file, file);
    assert.match(form.container.textContent ?? "", /already imported/i);
  } finally {
    Object.assign(globalThis, { XMLHttpRequest: original, fetch: originalFetch });
    await form.done();
  }
});
