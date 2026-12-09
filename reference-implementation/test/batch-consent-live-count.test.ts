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
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";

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
  JSDOM: new (html: string, options: { runScripts: "dangerously" }) => { window: { document: Page } };
};

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "seed-manifests");
const MANIFESTS = ["spotify", "reddit", "github"] as const;

// The review screen's "What it can read" caption says how many data sources the person is still
// sharing. The page script hides the sources they untick; the caption has to follow it.
test("batch review: the data-source count follows the sources still selected, down to none", async () => {
  const server = (await startServer({
    asPort: 0,
    dbPath: ":memory:",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
  })) as Awaited<ReturnType<typeof startServer>> & {
    asServer: { close: (cb: (err?: Error) => void) => void; closeAllConnections: () => void };
    rsServer: { close: (cb: (err?: Error) => void) => void; closeAllConnections: () => void };
  };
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
      details.push({
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        source: { id: manifest.connector_id, kind: "connector" },
        streams: [{ name: "*" }],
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

    const { document } = new JSDOM(html, { runScripts: "dangerously" }).window;
    const caption = () => document.querySelector("[data-approval-source-count]");
    const shown = () => [...document.querySelectorAll("[data-approval-source]")].filter((group) => !group.hidden).length;
    const boxes = [...document.querySelectorAll('input[name="approved_source_indexes"]')];
    assert.equal(boxes.length, 3);
    assert.equal(caption()?.textContent, "3 data sources");

    const untick = (box: PageElement) => {
      box.checked = false;
      box.dispatchEvent(new document.defaultView.Event("change", { bubbles: true }));
    };
    untick(boxes[0]!);
    untick(boxes[1]!);
    assert.equal(shown(), 1);
    assert.equal(caption()?.hidden, false);
    assert.equal(caption()?.textContent, "1 data source", "two of three offers unticked says one data source");

    untick(boxes[2]!);
    assert.equal(shown(), 0);
    assert.equal(caption()?.hidden, true, "with nothing selected the count is gone and only the empty message remains");
    assert.equal(document.querySelector("[data-hosted-consent-summary]")?.hidden, false);

    boxes[1]!.checked = true;
    boxes[1]!.dispatchEvent(new document.defaultView.Event("change", { bubbles: true }));
    assert.equal(caption()?.hidden, false);
    assert.equal(caption()?.textContent, "1 data source");
  } finally {
    server.asServer.closeAllConnections();
    server.rsServer.closeAllConnections();
    await Promise.allSettled([
      new Promise((resolve) => server.asServer.close(resolve)),
      new Promise((resolve) => server.rsServer.close(resolve)),
    ]);
  }
});
