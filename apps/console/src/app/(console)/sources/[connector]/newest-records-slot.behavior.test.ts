// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as navigation from "next/navigation";
import * as React from "react";
import { createElement, Suspense, type ComponentProps } from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";

Object.assign(globalThis, { React });
mock.module("server-only", { exports: {} });
mock.module("next/navigation", { exports: { ...navigation, useRouter: () => ({ refresh() {} }) } });
mock.module(new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, { exports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) } });

/**
 * Risk: the page of a source with years of data stayed empty until its newest records were read. Its name, state and
 * kinds are drawn first now; the newest records follow in the same place, with the same words as before.
 */
const page = import("./source-page.tsx");

const NOW = "2026-12-27T12:00:00.000Z";
type Slot = Awaited<typeof page>["NewestRecordsSlot"];
type Read = Awaited<ComponentProps<Slot>["read"]>;

function answerLater() {
  let answer!: (read: Read) => void;
  const read = new Promise<Read>((resolve) => { answer = resolve; });
  return { answer, read };
}

async function pageWith(read: Promise<Read>) {
  const { ConnectorPageView, NewestRecordsPending, NewestRecordsSlot } = await page;
  const { buildRecoveryDemoModel } = await import("./source-detail-demo-data.ts");
  const model = buildRecoveryDemoModel(19);
  const slot = createElement(Suspense, { fallback: createElement(NewestRecordsPending) },
    createElement(NewestRecordsSlot as never, { connectionId: model.connectionId, language: "en-US", now: Date.parse(NOW), read, zone: 0 }));
  return createElement(ConnectorPageView, { language: "en-US", model, newestRecordsSlot: slot, now: NOW, updateDemo: null });
}

const record = (recordId: string, title: string) => ({
  connectionId: "account-1", connectorId: "example", displayAt: "2026-12-26T12:00:00Z", displayIsSemantic: true,
  emittedAt: "2026-12-26T12:00:00Z", feedRole: "row", preview: { title }, recordId, stream: "notes",
}) as never;

const words = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

test("the page is drawn while its newest records are still read, and they follow in the order of the read", async () => {
  const { answer, read } = answerLater();
  const reader = (await renderToReadableStream(await pageWith(read))).getReader();
  const decode = new TextDecoder();
  // The page arrives in pieces; all of them come before the answer, or this read never ends.
  let first = "";
  while (!first.includes("Loading recent records…")) first += decode.decode((await reader.read()).value, { stream: true });
  assert.match(first, /What is here/, "the kinds are there");
  assert.match(first, /Newest records/);
  assert.doesNotMatch(first, /First note/);

  answer({ newestRecords: [record("a", "First note"), record("b", "Second note")] });
  let rest = "";
  for (let part = await reader.read(); !part.done; part = await reader.read()) rest += decode.decode(part.value);
  assert.ok(rest.indexOf("First note") >= 0 && rest.indexOf("First note") < rest.indexOf("Second note"));
});

test("a failed read says so in its place", async () => {
  const { NewestRecordsSlot } = await page;
  const slot = await NewestRecordsSlot({ connectionId: "account-1", language: "en-US", now: Date.parse(NOW), read: Promise.resolve({ newestRecordsFailed: true }), zone: 0 });
  assert.match(words(renderToStaticMarkup(slot)), /Newest records .*Could not load the newest records\. .*Try again/);
});

test("a source whose stored count says that it holds records is never told to have none", async () => {
  const { NewestRecordsSlot } = await page;
  const slot = await NewestRecordsSlot({ connectionId: "account-1", language: "en-US", now: Date.parse(NOW), read: Promise.resolve({ newestRecords: [] }), zone: 0 });
  assert.equal(renderToStaticMarkup(slot), "");
});
