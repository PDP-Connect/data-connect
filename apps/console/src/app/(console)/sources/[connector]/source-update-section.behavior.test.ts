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
const NOTICE = "The update changed after this page loaded. Nothing was updated.";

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
  const button = () => container.querySelector<HTMLButtonElement>("button[aria-label^=\"Update\"]")!;
  try {
    await render(offer("1.5.0", "b"));
    assert.match(container.textContent ?? "", /An update for Northwind is ready\./);
    await act(async () => button().click());
    assert.deepEqual(asked, [["claude-code", `sha256:${"b".repeat(64)}`]], "the request carries the release that was shown");
    // The page has not re-read yet: the same release is still on screen, and it must not be asked for again.
    assert.ok(container.textContent?.includes(NOTICE), "the reason is shown, in this page's words (no version numbers)");
    assert.doesNotMatch(container.textContent ?? "", /An update for Northwind is ready/, "the refused offer is not offered again");
    assert.equal(button().disabled, true);

    // The page re-reads and shows the release that is current now.
    await render(offer("1.6.0", "c"));
    const text = container.textContent ?? "";
    assert.ok(text.includes(NOTICE), "the reason stays beside the new offer");
    assert.match(text, /A newer update for Northwind is ready\./, "the current offer reads as the newer one");
    assert.doesNotMatch(text, /\d+\.\d+\.\d+|version/i, "this page says no version numbers");
    assert.equal(button().disabled, false);
    await act(async () => button().click());
    assert.deepEqual(asked.at(-1), ["claude-code", `sha256:${"c".repeat(64)}`], "confirming asks for the release now shown");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

const mount = async () => {
  const { SourceUpdateSlot } = await component;
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  const render = (model: SourceUpdateModel | null) =>
    act(async () => root.render(createElement(SourceUpdateSlot, { demoModel: model, displayName: "Northwind", version: null })));
  const done = async () => { await act(async () => root.unmount()); container.remove(); };
  return { container, done, render };
};

test("the refusal stays on the page when the refresh leaves no offer, because the release was withdrawn", async () => {
  asked.length = 0;
  answers = [{ ok: false, message: REASON, reason: "release_changed" }];
  const { container, done, render } = await mount();
  try {
    await render(offer("1.5.0", "b"));
    await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label^=\"Update\"]")!.click());
    // The page re-reads and finds no update to offer.
    await render(null);
    const text = container.textContent ?? "";
    assert.ok(text.includes(NOTICE), "the person still reads that nothing was updated");
    assert.equal(container.querySelector("button[aria-label^=\"Update\"]"), null, "there is nothing to confirm");
  } finally {
    await done();
  }
});

test("after a refusal, a different release the page could not confirm does not enable Update and does not say version", async () => {
  asked.length = 0;
  answers = [{ ok: false, message: REASON, reason: "release_changed" }];
  const { container, done, render } = await mount();
  try {
    await render(offer("1.5.0", "b"));
    await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label^=\"Update\"]")!.click());
    await render({ ...offer("1.6.0", "c"), confirmed: false });
    assert.equal(container.querySelector<HTMLButtonElement>("button[aria-label^=\"Update\"]")!.disabled, true);
    await render(offer("1.5.0", "b"));
    assert.doesNotMatch(container.textContent ?? "", /version/i, "the waiting words name no version");
    await render({ ...offer("1.6.0", "c"), confirmed: true });
    assert.equal(container.querySelector<HTMLButtonElement>("button[aria-label^=\"Update\"]")!.disabled, false, "a confirmed, different release can be confirmed");
    assert.match(container.textContent ?? "", /A newer update for Northwind is ready\./);
  } finally {
    await done();
  }
});

test("a release that was refused and is then confirmed current again by a newer reading can be updated, with the refusal cleared", async () => {
  asked.length = 0;
  answers = [{ ok: false, message: REASON, reason: "release_changed" }, { ok: true, version: "1.5.0" }];
  const { container, done, render } = await mount();
  try {
    await render(offer("1.5.0", "b"));
    await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label^=\"Update\"]")!.click());
    assert.equal(container.querySelector<HTMLButtonElement>("button[aria-label^=\"Update\"]")!.disabled, true, "waits for the page to re-read");
    // The page re-reads: nothing newer is current, so the same release is confirmed again.
    await render(offer("1.5.0", "b"));
    assert.equal(container.querySelector<HTMLButtonElement>("button[aria-label^=\"Update\"]")!.disabled, false);
    assert.doesNotMatch(container.textContent ?? "", /Checking|Nothing was updated/);
    await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label^=\"Update\"]")!.click());
    assert.deepEqual(asked.at(-1), ["claude-code", `sha256:${"b".repeat(64)}`]);
  } finally {
    await done();
  }
});

test("an update the server will not let this person make says who can, and offers no button to press again", async () => {
  asked.length = 0;
  answers = [{ ok: false, message: "Ask the person who runs this server to update it.", reason: "not_allowed" }];
  const { SourceUpdateSlot } = await component;
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(SourceUpdateSlot, { demoModel: offer("1.5.0", "b"), displayName: "Northwind", version: "1.4.0" })));
    await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label^=\"Update\"]")!.click());
    assert.equal(asked.length, 1);
    assert.equal(container.querySelector('[role="alert"]')?.textContent, "Ask the person who runs this server to update it.");
    assert.equal(container.querySelector("button"), null, "no Update button to press again");
    assert.doesNotMatch(container.textContent ?? "", /could not be done|admin/i);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
