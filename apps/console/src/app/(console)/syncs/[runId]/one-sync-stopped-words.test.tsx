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
  const model = {
    ...oneSyncPractice("interrupted", Date.now()),
    evidence: { reason: "owner_cancelled", error: null, connector_error: null },
    outcome: "stopped",
    ...(viewerIsRunOwner === undefined ? {} : { viewerIsRunOwner }),
  };
  return textOf(renderToStaticMarkup(React.createElement(OneSyncView, { language: "en-US", model: model as never, offset: 0, practice: true })));
}

test("typed owner-cancelled evidence uses canonical words only for a verified owner", async () => {
  assert.match(await stoppedPage(true), /You stopped it before it finished\./);
  assert.match(await stoppedPage(false), /It was stopped before it finished\./);
  assert.match(await stoppedPage(undefined), /It was stopped before it finished\./, "unknown ownership uses neutral words");
  assert.doesNotMatch(await stoppedPage(false), /You stopped/);
});
