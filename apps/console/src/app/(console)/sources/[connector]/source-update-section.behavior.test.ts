// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import type { SourceUpdateModel } from "./source-update-section.tsx";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
Object.assign(globalThis, {
  React,
  document: dom.window.document,
  window: dom.window,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });

const asked: Array<[string, string]> = [];
let answers: Array<{ ok: true; version: string } | { ok: false; message: string; reason: string }> = [];
mock.module("next/navigation", { namedExports: { usePathname: () => "/data-sources", useRouter: () => ({ refresh() {} }) } });
mock.module(new URL("../add/connector-install-actions.ts", import.meta.url).href, {
  namedExports: {
    updateConnectorAction: async (key: string, digest: string) => {
      asked.push([key, digest]);
      return answers.shift() ?? { ok: true, version: "?" };
    },
  },
});
const component = import("./source-update-section.tsx");

const offer = (version: string, digest: string): SourceUpdateModel => ({
  confirmed: true,
  connectorKey: "claude-code",
  currentVersion: "1.4.0",
  otherSources: [],
  targetDigest: `sha256:${digest.repeat(64)}`,
  targetVersion: version,
});

const REASON = "The newest version of this service changed after this page loaded. Nothing was updated. Reload the page to see the current version.";

test("after a refusal the reason stays beside the current offer, which names its version, and Update waits for that offer", async () => {
  asked.length = 0;
  answers = [{ ok: false, message: REASON, reason: "release_changed" }, { ok: true, version: "1.6.0" }];
  const { SourceUpdateSlot } = await component;
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  const render = (model: SourceUpdateModel) =>
    act(async () => root.render(createElement(SourceUpdateSlot, { demoModel: model, displayName: "Northwind", version: "1.4.0" })));
  const button = () => container.querySelector<HTMLButtonElement>("button")!;
  try {
    await render(offer("1.5.0", "b"));
    assert.match(container.textContent ?? "", /An update for Northwind is ready: version 1\.5\.0\./);
    await act(async () => button().click());
    assert.deepEqual(asked, [["claude-code", `sha256:${"b".repeat(64)}`]], "the request carries the release that was shown");
    // The page has not re-read yet: the same release is still on screen, and it must not be asked for again.
    assert.ok(container.textContent?.includes(REASON), "the reason is shown");
    assert.doesNotMatch(container.textContent ?? "", /version 1\.5\.0/, "the refused offer is not offered again");
    assert.equal(button().disabled, true);

    // The page re-reads and shows the release that is current now.
    await render(offer("1.6.0", "c"));
    const text = container.textContent ?? "";
    assert.ok(text.includes(REASON), "the reason stays beside the new offer");
    assert.match(text, /An update for Northwind is ready: version 1\.6\.0\./, "the current version is named");
    assert.equal(button().disabled, false);
    await act(async () => button().click());
    assert.deepEqual(asked.at(-1), ["claude-code", `sha256:${"c".repeat(64)}`], "confirming asks for the release now shown");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
