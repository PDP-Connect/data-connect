// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act, createElement } from "react";
import { buildHistory, type ConfigRevisionWire } from "./connection-config-view-model.ts";
import { hasOutdatedCollector, keptKinds, keptKindsProposal } from "./kept-kinds.ts";
import { buildSourcePracticeModel } from "./source-page-practice.ts";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
Object.assign(globalThis, { React, document: dom.window.document, window: dom.window, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
const saves: { kept: Record<string, boolean> }[] = [];
const answers: { accept: boolean; revision: number }[] = [];
let outcome: { ok: true } | { ok: false; stale: boolean } = { ok: true };
mock.module("next/navigation", { namedExports: { usePathname: () => "/data-sources", useRouter: () => ({ refresh() {} }) } });
mock.module(new URL("./config-actions.ts", import.meta.url).href, {
  namedExports: {
    answerKeptKindsAction: async (input: (typeof answers)[number]) => { answers.push(input); return outcome; },
    saveKeptKindsAction: async (input: (typeof saves)[number]) => { saves.push(input); return outcome; },
  },
});

const STREAMS = [{ name: "messages" }, { name: "function_calls" }];

async function mounted(props: { leftOut?: string[]; outdatedCollector?: boolean; proposal?: { by: string; leftOut: string[]; revision: number } }, check: (container: HTMLElement) => Promise<void>) {
  const { WhatToKeep } = await import("./what-to-keep.tsx");
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(WhatToKeep, {
      base: { epoch: 1, revision: 4 }, connectionId: "cin", connectorId: "northwind", kinds: keptKinds(STREAMS, props.leftOut ?? []),
      outdatedCollector: props.outdatedCollector ?? false, proposal: props.proposal ?? null,
    })));
    await check(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

const press = async (container: HTMLElement, label: string) => {
  const button = [...container.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
  assert.ok(button, label);
  await act(async () => button.click());
};
const toggle = async (container: HTMLElement, name: string) => {
  const box = container.querySelector<HTMLInputElement>(`#keep-${name}`);
  assert.ok(box, name);
  await act(async () => box.click());
};

test("switching a kind off says that nothing stored goes, and saves every kind with its answer", async () => {
  saves.length = 0;
  outcome = { ok: true };
  await mounted({}, async (container) => {
    assert.equal(container.querySelector("button"), null, "nothing to save before a change");
    await toggle(container, "function_calls");
    assert.match(container.querySelector("[data-testid=kept-kinds-off]")?.textContent ?? "", /will not be copied\. What is already here stays\./);
    await press(container, "Save");
    assert.deepEqual(saves.map((save) => save.kept), [{ function_calls: false, messages: true }]);
    assert.match(container.querySelector("[role=status]")?.textContent ?? "", /Saved\. The next sync follows your choice\./);
  });
});

test("the last kind cannot be switched off, and a choice made against older settings is not called saved", async () => {
  outcome = { ok: false, stale: true };
  await mounted({ leftOut: ["function_calls"] }, async (container) => {
    await toggle(container, "messages");
    const save = [...container.querySelectorAll("button")].find((node) => node.textContent === "Save");
    assert.equal(save?.disabled, true);
    assert.match(container.textContent ?? "", /Keep at least one\./);
    await toggle(container, "messages");
    await toggle(container, "function_calls");
    assert.match(container.querySelector("[data-testid=kept-kinds-on]")?.textContent ?? "", /Copy everything again/);
    await press(container, "Save");
    assert.match(container.querySelector("[role=alert]")?.textContent ?? "", /have changed in the meantime/);
    assert.equal(container.querySelector("[role=status]"), null);
  });
});

test("an app's proposal waits for the person, and saying no reaches the server", async () => {
  answers.length = 0;
  outcome = { ok: true };
  await mounted({ proposal: { by: "An app", leftOut: ["function calls"], revision: 5 } }, async (container) => {
    assert.match(container.textContent ?? "", /An app asked to keep everything except function calls\. Nothing changes until you confirm\./);
    await press(container, "Don’t change");
    assert.deepEqual(answers.map(({ accept, revision }) => ({ accept, revision })), [{ accept: false, revision: 5 }]);
  });
});

test("with a collector that is too old, the page says that it still copies everything", async () => {
  await mounted({ outdatedCollector: true }, async (container) => {
    assert.match(container.textContent ?? "", /too old to follow this choice\. It copies everything until you update it\./);
  });
  assert.equal(hasOutdatedCollector([{ outbox_diagnostics: { total: 3 } }]), true);
  assert.equal(hasOutdatedCollector([{ outbox_diagnostics: { follows_settings: true, total: 3 } }]), false);
  assert.equal(hasOutdatedCollector([{ outbox_diagnostics: null }]), false, "one that has not checked in says nothing");
  const silent = { last_heartbeat_at: "2026-12-27T12:00:00.000Z", outbox_diagnostics: null };
  assert.equal(hasOutdatedCollector([{ ...silent, last_heartbeat_status: "healthy" }]), true, "the oldest ones say nothing at all about it");
  assert.equal(hasOutdatedCollector([{ ...silent, last_heartbeat_status: "blocked" }]), false);
});

test("a proposal about what to keep is asked there; one that changes more is asked under Settings", () => {
  const [base] = buildSourcePracticeModel("settings-left-out-question")?.configRevisions ?? [];
  assert.ok(base);
  const active: ConfigRevisionWire = { ...base, config: { HISTORY_DAYS: 30 }, revision: 1, status: "active" };
  const only: ConfigRevisionWire = { ...base, config: { $streams: { sessions: false }, HISTORY_DAYS: 30 }, revision: 2 };
  assert.equal(keptKindsProposal([active, only], active)?.revision, 2);
  assert.equal(keptKindsProposal([active, { ...only, config: { ...only.config, HISTORY_DAYS: 60 } }], active), null);
  assert.equal(keptKindsProposal([{ ...only, revision: 1 }, { ...active, revision: 2 }], { ...active, revision: 2 }), null, "older than the settings in force");
  assert.deepEqual(buildHistory([active, only], null, 1).map((entry) => entry.changedKeys), [["$streams"], ["HISTORY_DAYS"]]);
  const never: ConfigRevisionWire = { ...only, confirmed_at: null, option_kind: "collection_scope", status: "superseded" };
  const next: ConfigRevisionWire = { ...active, config: { HISTORY_DAYS: 60 }, revision: 3 };
  assert.deepEqual(buildHistory([active, never, next], null, 3)[0]?.changedKeys, ["HISTORY_DAYS"], "a proposal nobody confirmed changed nothing");
});
