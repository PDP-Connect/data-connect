// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
mock.module("server-only", { namedExports: {} });
import * as navigation from "next/navigation";
mock.module("next/navigation", { namedExports: { ...navigation, useRouter: () => ({ refresh() {}, replace() {} }) } });

const textOf = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

async function stoppedPage(viewerIsRunOwner: boolean | undefined) {
  const { oneSyncPractice } = await import("./one-sync-model.ts");
  const { OneSyncView } = await import("./one-sync-view.tsx");
  const model = { ...oneSyncPractice("interrupted", Date.now()), outcome: "stopped", ...(viewerIsRunOwner === undefined ? {} : { viewerIsRunOwner }) };
  return textOf(renderToStaticMarkup(React.createElement(OneSyncView, { model: model as never, offset: 0, practice: true })));
}

test("a stopped sync says \"You stopped this\" only to the person whose sync it was", async () => {
  assert.match(await stoppedPage(true), /You stopped this\./);
  assert.match(await stoppedPage(undefined), /You stopped this\./, "a row that says nothing keeps the single-person words");
  const other = await stoppedPage(false);
  assert.match(other, /This sync was stopped\. What was copied before it stopped is kept\./);
  assert.doesNotMatch(other, /You stopped/);
});
