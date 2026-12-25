// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The page under "You hold the keys" is the app's own approval page, built from two inputs: the practice person's approval and the
// source's shipped manifest. These tests hold it to them: a type reads as the manifest names it, the source shows once, who asks and
// which source are the approval's, the types Sam ticked start ticked and no others, and a change to the manifest's wording changes the page.

import assert from "node:assert/strict";
import test from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SAM_MOMENTS, type SamSliceMoment } from "../../../../e2e/scenes/scenes/site-person.ts";
import { approvalExampleHeadline, approvalExampleModel } from "./approval-example.ts";
import { sliceView } from "./moments.ts";
import { type Manifest, shippedManifest } from "./sam-rows.ts";

type Described = Omit<Manifest, "streams"> & { streams: { name: string; display: { label: string } }[] };

const slice = SAM_MOMENTS.find((moment): moment is SamSliceMoment => moment.key === "slice")!;
const connector = slice.sources[0]!;
const described = (): Described => structuredClone(shippedManifest(connector)) as unknown as Described;

test("each type reads under the name the shipped manifest gives it, and the source's name shows once", async () => {
  const model = await approvalExampleModel();
  const manifest = described();
  assert.equal(model.sources.length, slice.sources.length);
  const [source] = model.sources;
  assert.deepEqual(source!.streams.map((stream) => stream.label), manifest.streams.map((stream) => stream.display.label));
  assert.deepEqual(source!.streams.map((stream) => stream.name), manifest.streams.map((stream) => stream.name));
  assert.equal(model.sources.filter((one) => one.name === source!.name).length, 1);
});

test("who asks and which source are the approval's, and the headline is the one the page draws", async () => {
  const model = await approvalExampleModel();
  assert.equal(model.client.name, sliceView().app);
  assert.deepEqual(model.sources.map((source) => source.connectorId), sliceView().sources.map((source) => shippedManifest(source.connectorId).connector_id));
  assert.deepEqual(model.sources.map((source) => source.name), sliceView().sources.map((source) => source.name));
  // The console's files draw with the classic JSX transform, which reads React from the global scope (as its own parity test does).
  Object.assign(globalThis, { React });
  const { ExampleScreen } = await import("./(example)/approval-example/example-screen.tsx");
  const html = renderToStaticMarkup(createElement(ExampleScreen, { model }));
  const heading = /<h1[^>]*>([\s\S]*?)<\/h1>/u.exec(html)?.[1]?.replace(/<[^>]+>/gu, "");
  assert.equal(heading, approvalExampleHeadline(model));
});

test("the types the page starts ticked are exactly the ones the practice approval says Sam ticked, and the page counts them", async () => {
  const model = await approvalExampleModel();
  const ticked = model.sources.flatMap((source) => source.streams.filter((stream) => stream.selected).map((stream) => stream.name));
  assert.deepEqual([...ticked].sort(), [...slice.types].sort());
  // Exactly: the sources have more types than Sam ticked, so "all ticked" or "none ticked" would not pass.
  assert.ok(model.sources.flatMap((source) => source.streams).length > slice.types.length);
  Object.assign(globalThis, { React });
  const { ExampleScreen } = await import("./(example)/approval-example/example-screen.tsx");
  const counts = /aria-label="[^"]*, (\d+) of (\d+) types"/u.exec(renderToStaticMarkup(createElement(ExampleScreen, { model })));
  assert.deepEqual(counts?.slice(1).map(Number), [slice.types.length, described().streams.length]);
});

test("a practice approval that ticks a type the source's manifest does not have fails, and names it", async () => {
  await assert.rejects(approvalExampleModel(shippedManifest, { ...sliceView(), types: [...slice.types, "a_type_no_manifest_has"] }), /a_type_no_manifest_has/u);
});

test("a change to the manifest's wording for a type changes the page", async () => {
  const model = await approvalExampleModel((id) => {
    if (id !== connector) return shippedManifest(id);
    const manifest = described();
    manifest.streams[0]!.display.label = "A made-up name for the first type";
    return manifest as unknown as Manifest;
  });
  assert.equal(model.sources[0]!.streams[0]!.label, "A made-up name for the first type");
});

test("the example's own address is kept out of search, and says it is not a real request", async () => {
  Object.assign(globalThis, { React });
  const { metadata } = await import("./(example)/approval-example/page.tsx");
  assert.deepEqual(metadata.robots, { follow: false, index: false });
  assert.match(String(metadata.title), /not a real request/u);
});
