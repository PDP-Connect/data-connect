// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Review gate: the "Choose a way" list and a way's first turn-on read as plain sentences.
//
// Each way states four facts in the relay library's words, in order: what you get, what it costs and whether it needs
// an account, what must already be on this computer, who can read what passes through. A first turn-on is a plain
// confirmation: its question, its sentences, Turn on and Cancel. Technical words never reach the page; they go to
// "Copy details for support". The words come from the installed library: each way's definition as it ships, and the
// library's own list of ways when it can run here.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";
import type { RouteSnapshot } from "@tnunamak/gozar";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { untrustedStatePathReason } from "../../../../../../reference-implementation/test/helpers/trusted-state-path.ts";
import type { requestReachability } from "./reachability-client.ts";
import { snapshot, step } from "./remote-access-snapshots.fixture.ts";
import type { ListedWay } from "./remote-access-view.ts";

mock.module(new URL("./owner-password-first-setup-actions.ts", import.meta.url).href, {
  namedExports: { canOpenOwnerPasswordWindowAction: async () => true, requestOwnerPasswordWindowAction: async () => ({ ok: true }) },
});
mock.module(new URL("./reachability-client.ts", import.meta.url).href, {
  namedExports: { requestReachability: async () => { throw new Error("Use the test transport"); } },
});

/** Words that never reach the page: the library's name, its technical terms, loopback, and port numbers. */
const TECHNICAL = /gozar|ephemeral|reach not established|payload|owner-managed proxy|known-hosts|127\.0\.0\.1|\bport\b|\b\d{2,5}\b/iu;
/** Said only for an address that was on and stopped. */
const AGAIN = /needs you|\bagain\b/iu;

type Person = { title: string; address: string; cost: string; needs: string; readers: string; confirm: { title: string; body: string } };

/** Every way the installed library ships, with the words its definition gives a person. */
async function shippedWays(): Promise<{ id: string; reach: string; person: Person; technical: string }[]> {
  const root = join(dirname(createRequire(import.meta.url).resolve("@tnunamak/gozar/package.json")), "adapters", "providers");
  const ways = [];
  for (const folder of (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory())) {
    const definition = await readFile(join(root, folder.name, "definition.json"), "utf8").catch(() => null);
    if (definition === null) continue; // a shared folder, not a way
    const { adapter } = JSON.parse(definition);
    ways.push({ id: adapter.id, reach: adapter.capabilities.reach, person: adapter.person, technical: [adapter.label, adapter.needs, adapter.capabilities.cost.summary, adapter.disclosure.text].join("\n") });
  }
  return ways;
}

const needOf = (reach: string): ListedWay["need"] => (reach === "tailnet" || reach === "lan" ? reach : "internet");

/** A way as the server lists it, carrying the library's words for it. */
const listed = (way: Awaited<ReturnType<typeof shippedWays>>[number]): ListedWay =>
  ({
    id: `${way.id}:session`,
    kind: "session",
    lifetime: "session",
    disclosures: null,
    words: {
      name: way.person.title,
      address: way.person.address,
      cost: way.person.cost,
      needs: way.person.needs,
      readers: way.person.readers,
      confirm: { title: way.person.confirm.title, body: way.person.confirm.body.replace("{app}", () => "DataConnect") },
      support: way.technical,
    },
    facts: [{ id: "cost", label: "Cost", value: way.technical }],
    steps: 1,
    asks: ["approve"],
    reach: way.reach,
    addressMayChange: true,
    need: needOf(way.reach),
  }) as unknown as ListedWay;

/** The page's text inside one region, as a person reads it. */
async function draw(state: { route: RouteSnapshot | null; stayOn?: unknown }, ways: ListedWay[], region: string): Promise<{ text: string; buttons: string[]; rows: string[] }> {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://127.0.0.1:37807/settings/remote-access" });
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
  });
  const { createRoot } = await import("react-dom/client");
  const { RemoteAccessSetting } = await import("./remote-access-setting.tsx");
  const root = createRoot(dom.window.document.querySelector("#root")!);
  const data: Record<string, unknown> = {
    "/state": { passwordSet: true, stayOn: null, ...state },
    "/ways": { ways, absent: [] },
    "/host-settings": { known: false, reason: "host-supervisor-unavailable" },
    "/host-capabilities": { "host.platform": { known: true, value: "linux" } },
  };
  const request = (async (path: string) => ({ ok: true, data: data[path.split("?")[0]!] ?? {} })) as unknown as typeof requestReachability;
  try {
    await act(async () => root.render(createElement(RemoteAccessSetting, { request, appVersion: "0.0.0-test" })));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const container = dom.window.document.querySelector("#root")!;
    const part = region === "#root" ? container : container.querySelector(region);
    assert.ok(part, `the page draws ${region}`);
    return {
      text: part.textContent ?? "",
      buttons: [...part.querySelectorAll("button")].map((button) => button.textContent ?? ""),
      rows: [...part.querySelectorAll("[aria-label^='Turn on']")].map((button) => button.parentElement?.textContent ?? ""),
    };
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
}

test("each way in Choose a way states its four sentences, in order, and no technical word", async () => {
  const shipped = await shippedWays();
  assert.ok(shipped.length >= 9, "the installed library ships its ways");
  const ways = shipped.map(listed);
  const { text, buttons, rows } = await draw({ route: null }, ways, 'fieldset[aria-label="Choose a way"]');
  assert.equal(rows.length, shipped.length, "each way has its own row");
  for (const way of shipped) {
    const mine = rows.filter((row) => row.includes(way.person.title) && row.includes(way.person.address));
    assert.equal(mine.length, 1, `${way.id} is listed once`);
    const at = [way.person.title, way.person.address, way.person.cost, way.person.needs, way.person.readers].map((sentence) => mine[0]!.indexOf(sentence));
    assert.ok(at.every((index) => index >= 0), `${way.id} shows its name and its four sentences`);
    assert.deepEqual([...at].sort((a, b) => a - b), at, `${way.id} says them in order`);
  }
  assert.doesNotMatch(text, TECHNICAL);
  assert.equal(buttons.filter((label) => label === "Copy details for support").length, shipped.length, "each way's technical text is one copy away");
});

test("a way's first turn-on is a plain confirmation: its question, its sentences, Turn on and Cancel", async () => {
  for (const way of await shippedWays()) {
    const row = listed(way);
    const route = snapshot({
      intent: "on",
      status: "needs-you",
      revision: 2,
      step: step({
        kind: "approve",
        reason: "first-time",
        words: { title: row.words.confirm!.title, body: row.words.confirm!.body, help: null, support: way.technical },
        // What the approval covers stays in the step; the page shows none of it.
        facts: [{ id: "cost", label: "Cost", value: way.technical, known: true }] as never,
        target: "127.0.0.1:7664",
        disclosures: null as never,
        reach: "internet",
        check: { vantage: "public" },
      } as never),
    });
    const { text, buttons } = await draw({ route }, [], "#root");
    assert.match(text, new RegExp(`^${row.words.confirm!.title.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`, "u"), `${way.id} opens with its question`);
    assert.ok(text.includes(row.words.confirm!.body), `${way.id} says its confirmation`);
    assert.deepEqual(buttons.filter((label) => label !== "Copy details for support"), ["Turn on", "Cancel"], `${way.id} asks Turn on or Cancel`);
    assert.ok(buttons.includes("Copy details for support"), `${way.id} keeps its technical text one copy away`);
    assert.doesNotMatch(text, TECHNICAL, way.id);
    assert.doesNotMatch(text, AGAIN, `${way.id}: nothing was on, so nothing needs you again`);
  }
});

const scratch = process.env.TMPDIR ?? "";
const untrusted = scratch ? untrustedStatePathReason(scratch) : "TMPDIR is not set";

test(
  "the library's own list names each way once, in plain words",
  { skip: untrusted ? `the library refuses every state path here: ${untrusted}` : false },
  async () => {
    const home = await mkdtemp(join(scratch, "plain-words-"));
    try {
      const { createGozar } = await import("@tnunamak/gozar");
      const library = createGozar({ forwardHome: home });
      const ways: ListedWay[] = [];
      for (const need of ["internet", "tailnet", "lan"] as const) {
        const request = { app: "dataconnect", appName: "DataConnect", port: 7664, needs: { reach: need }, protection: "sign-in-required" as const, owner: "plain-words" };
        for (const way of await library.forward.plan(request)) ways.push({ ...way, need });
      }
      const names = ways.map((way) => way.words.name);
      assert.deepEqual(names, [...new Set(names)], "each way is listed once");
      const { text } = await draw({ route: null }, ways, 'fieldset[aria-label="Choose a way"]');
      assert.doesNotMatch(text, TECHNICAL);
      for (const way of ways) assert.equal(text.split(way.words.name).length - 1 >= 1, true, `${way.words.name} is listed`);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
);
