// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// jsdom is loaded through `require` so its ambient DOM types stay out of this program (see the comment on
// `exclude` in tsconfig.json); only the few members this test touches are described here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startServer } from "../server/index.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";

interface PageElement {
  checked: boolean;
  dispatchEvent(event: unknown): boolean;
  hidden: boolean;
  textContent: string | null;
}
interface Page {
  defaultView: { Event: new (type: string, init?: { bubbles: boolean }) => unknown };
  querySelector(selector: string): PageElement | null;
  querySelectorAll(selector: string): Iterable<PageElement>;
}
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (
    html: string,
    options: { runScripts: "dangerously" }
  ) => { window: { document: Page; FormData: new (form: unknown) => Iterable<[string, unknown]> } };
};

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "seed-manifests");
const MANIFESTS = ["spotify", "reddit", "github"] as const;

interface BatchPage {
  asUrl: string;
  document: Page;
  form: unknown;
  requestUri: string;
  window: { FormData: new (form: unknown) => Iterable<[string, unknown]> };
}

async function withBatchPage(fn: (page: BatchPage) => Promise<void>): Promise<void> {
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const details = [];
    for (const name of MANIFESTS) {
      const manifest = JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as { connector_id: string };
      // biome-ignore lint/performance/noAwaitInLoops: Sequential setup keeps the source order fixed.
      const registered = await fetch(`${asUrl}/connectors`, {
        body: JSON.stringify(manifest),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      });
      assert.ok(registered.status < 400);
      // Each source needs a connection of the person's own, or the request has nothing to be granted against.
      const connectorId = new URL(manifest.connector_id).pathname.split("/").filter(Boolean).at(-1);
      assert.ok(connectorId);
      const now = new Date().toISOString();
      await createSqliteConnectorInstanceStore().upsert({
        connectorId,
        connectorInstanceId: `cin_count_${connectorId}`,
        createdAt: now,
        displayName: `${connectorId} count fixture`,
        ownerSubjectId: "owner_local",
        sourceBinding: { fixture: connectorId },
        sourceBindingKey: `count:${connectorId}`,
        sourceKind: "manual",
        status: "active",
        updatedAt: now,
      });
      details.push({
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        source: { id: manifest.connector_id, kind: "connector" },
        streams: [{ fields: ["*"], name: "*" }],
        type: "https://pdpp.dev/data-access",
      });
    }
    const par = await fetch(`${asUrl}/oauth/par`, {
      body: JSON.stringify({ authorization_details: details, client_display: { name: "Longview" }, client_id: "longview" }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    const { request_uri: requestUri } = (await par.json()) as { request_uri: string };
    const html = await (await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`)).text();
    const window = new JSDOM(html, { runScripts: "dangerously" }).window;
    const form = window.document.querySelector("#hosted-ui-batch-per-source-form");
    assert.ok(form);
    await fn({ asUrl, document: window.document, form, requestUri, window });
  } finally {
    await closeTestServer(server);
  }
}

function change(page: BatchPage, box: PageElement, checked: boolean) {
  box.checked = checked;
  box.dispatchEvent(new page.document.defaultView.Event("change", { bubbles: true }));
}

// The count stands once, in the foot summary line: no caption above the rows repeats it.
// The page script hides the type list under each source they untick; the foot count has to follow it.
test("batch review: the foot data-source count follows the sources still selected, down to none", async () => {
  await withBatchPage(async (page) => {
    const { document } = page;
    const caption = () => document.querySelector("[data-approval-source-count]");
    const foot = () => document.querySelector("[data-approval-summary]");
    const shown = () => [...document.querySelectorAll("[data-approval-source]")].filter((group) => !group.hidden).length;
    const boxes = [...document.querySelectorAll('input[name="approved_source_indexes"]')];
    assert.equal(boxes.length, 3);
    assert.equal(document.querySelector(".hosted-ui-consent-kinds"), null, "one list: no second kinds list");
    assert.equal(caption(), null, "no count above the rows");
    assert.match(foot()?.textContent ?? "", /^3 data sources/);

    change(page, boxes[0]!, false);
    change(page, boxes[1]!, false);
    assert.equal(shown(), 1);
    assert.equal(caption(), null, "still no count above the rows");
    assert.match(foot()?.textContent ?? "", /^1 data source\b/);

    change(page, boxes[2]!, false);
    assert.equal(shown(), 0);
    assert.equal(foot()?.hidden, true, "with nothing selected the foot count is gone and only the empty message remains");
    assert.equal(document.querySelector("[data-hosted-consent-summary]")?.hidden, false);

    change(page, boxes[1]!, true);
    assert.match(foot()?.textContent ?? "", /^1 data source\b/, "one again, in the foot only");
    change(page, boxes[0]!, true);
    assert.equal(caption(), null);
    assert.match(foot()?.textContent ?? "", /^2 data sources/);
  });
});

// A source left ticked with every type of data unticked shares nothing. The page's count says so, and the
// review that follows has to list the same sources, not fall back to what the app first asked for.
test("batch review: a source with its last type unticked is left out of the review, as the page's count leaves it out", async () => {
  await withBatchPage(async (page) => {
    const { document } = page;
    const shown = () =>
      [...document.querySelectorAll("[data-approval-source]")].filter((group) => !group.hidden).length;
    const typeBoxes = [...document.querySelectorAll('input[name="narrow_streams_0"]')];
    assert.ok(typeBoxes.length >= 1);
    assert.equal(document.querySelector('input[name="approved_source_indexes"][value="0"]')?.checked, true);
    for (const box of typeBoxes) change(page, box, false);
    assert.equal(shown(), 2, "the page counts two sources once the first has no type left");
    assert.equal(document.querySelector("[data-approval-source-count]"), null, "no count above the rows");
    assert.match(document.querySelector("[data-approval-summary]")?.textContent ?? "", /^2 data sources/);

    // This assertion reads the JSON review API, not the hosted page's affirmative form action.
    const posted: Record<string, string | string[]> = {};
    for (const [key, value] of new page.window.FormData(page.form)) {
      const text = String(value);
      const prior = posted[key];
      posted[key] = prior === undefined ? text : Array.isArray(prior) ? [...prior, text] : [prior, text];
    }
    const response = await fetch(`${page.asUrl}/consent/review`, {
      body: JSON.stringify(posted),
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(response.status, 200, await response.clone().text());
    const { approval_review: review } = (await response.json()) as { approval_review: { approved_source_indexes: number[] } };
    assert.deepEqual(review.approved_source_indexes, [1, 2], "the review lists the two sources the page counted");
  });
});
