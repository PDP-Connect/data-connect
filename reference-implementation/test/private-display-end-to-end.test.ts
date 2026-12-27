// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A source that opens a browser, on a Linux computer with and without a private display: the real server and its
// scheduler, with a stand-in for the desktop app that starts the browser.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { getDb } from "../server/db.ts";
import { DAY, install, until } from "./helpers/installed-sources.ts";

const onLinux = { skip: process.platform === "linux" ? false : "only Linux asks for a private display" };

/** The desktop app: `display` is what it says and does about a private display. */
async function desktopApp(t: TestContext, connector: string, display: "breaks" | "missing" | "ready") {
  const starts: { headless: boolean; private_display?: boolean }[] = [];
  const app = { display, starts };
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const answer = (status: number, body?: unknown) =>
      response.writeHead(status, { "content-type": "application/json" }).end(body ? JSON.stringify(body) : undefined);
    if (request.method === "GET" && request.url === "/browser-surface/capabilities") {
      return answer(200, { private_display: app.display !== "missing", protocol_version: 1 });
    }
    if (request.method !== "POST") {
      return answer(204);
    }
    const { headless, private_display } = JSON.parse(text);
    starts.push({ headless, ...(private_display === undefined ? {} : { private_display }) });
    if (private_display && app.display !== "ready") {
      return answer(500, { error: "private_display_unavailable", message: "Xvfb was not ready in time" });
    }
    return answer(200, { cdp_url: "http://127.0.0.1:9/browser", surface_id: `host-${starts.length}` });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = {
    PDPP_BROWSER_SURFACE_HOST_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    PDPP_BROWSER_SURFACE_HOST_TOKEN: "synthetic-token",
    PDPP_BROWSER_SURFACE_MODE: "host",
    PDPP_NEKO_MANAGED_CONNECTORS: connector,
  };
  Object.assign(process.env, env);
  t.after(() => {
    for (const name of Object.keys(env)) delete process.env[name];
    server.close();
  });
  return app;
}

/** How each sync ended. The scheduler also notes once, as skipped, that it waits for the person. */
const synced = (source: { runs: () => string[] }) => source.runs().filter((status) => status !== "skipped");
const VISIBLE = { headless: false };
const PRIVATE = { headless: false, private_display: true };

test("without a private display a scheduled sync opens nothing, tells the person once and waits; Sync now works", onLinux, async (t) => {
  const app = await desktopApp(t, "no-display", "missing");
  const source = await install(t, "no-display", {}, undefined, { appBrowser: true });
  await source.connect();
  assert.deepEqual(synced(source), ["failed"]);
  assert.deepEqual(app.starts, [], "the app was not asked to start a browser");
  await until("the notice", () => source.pushes() === 1);
  const waiting = { crashes: 0, reason: "display_missing", start: "person" };
  const { hold, human_attention_needed, next_due_at } = await source.schedule();
  assert.deepEqual(hold, waiting);
  assert.equal(human_attention_needed, true);
  assert.equal(next_due_at, null);
  assert.deepEqual(
    getDb().prepare("SELECT failure_reason FROM run_history WHERE connector_id = 'no-display' AND status <> 'skipped'").all(),
    [{ failure_reason: "private_display_unavailable" }]
  );

  await source.quietFor(3 * DAY, DAY);
  assert.deepEqual(synced(source), ["failed"], "the next checks are no new failures");

  await source.sync();
  await until("the person's sync", () => synced(source).at(-1) === "succeeded");
  assert.deepEqual(app.starts, [VISIBLE], "a sync the person starts shows its browser, as before");
  await source.quietFor(3 * DAY, DAY);
  assert.deepEqual((await source.schedule()).hold, waiting, "the page goes on saying that nothing syncs by itself");
  await source.restart();
  await source.quietFor(2 * DAY, DAY);
  assert.equal(source.pushes(), 1, "one notice, also after a restart");

  app.display = "ready";
  await source.runsAfter(DAY);
  assert.equal(synced(source).at(-1), "succeeded", "it starts by itself once Xvfb is installed");
  assert.deepEqual(app.starts, [VISIBLE, PRIVATE]);
  assert.equal((await source.schedule()).hold, null);
});

test("an Xvfb that does not start ends the tries after the second, and never opens a visible browser", onLinux, async (t) => {
  const app = await desktopApp(t, "broken-display", "breaks");
  const source = await install(t, "broken-display", {}, undefined, { appBrowser: true });
  await source.connect();
  assert.equal((await source.schedule()).hold, null);
  await source.runsAfter(2 * DAY);
  await until("the notice", () => source.pushes() === 1);
  assert.equal((await source.schedule()).hold?.reason, "display_missing");
  await source.quietFor(3 * DAY, DAY);
  assert.deepEqual(synced(source), ["failed", "failed"]);
  assert.ok(app.starts.length >= 2 && app.starts.every((start) => start.private_display === true));

  await source.opensNoBrowser();
  assert.equal((await source.schedule()).hold, null, "a newer connector without a browser ends the wait, also after two refusals");
});

test("a source whose newer connector opens no browser goes on without a private display", onLinux, async (t) => {
  await desktopApp(t, "no-longer", "missing");
  const source = await install(t, "no-longer", {}, undefined, { appBrowser: true });
  await source.connect();
  assert.equal((await source.schedule()).hold?.reason, "display_missing");
  await source.opensNoBrowser();
  assert.equal((await source.schedule()).hold, null);
});
