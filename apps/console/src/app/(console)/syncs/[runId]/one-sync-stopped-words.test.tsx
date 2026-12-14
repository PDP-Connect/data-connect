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

test("row 44: a stopped sync's technical page says stopped, with no gaps box or empty collected block", async () => {
  const { readFile } = await import("node:fs/promises");
  const tech = await readFile(new URL("./technical-page.tsx", import.meta.url), "utf8");
  assert.match(tech, /personStopped \? "It was stopped before it finished\."/);
  assert.match(tech, /\{personStopped \? null : <KnownGapsSection/);
  assert.match(tech, /if \(stopped && visibleKinds\.length === 0\) \{\s*return null;/);
});

test("row 45: on a phone the time sits at the right of every row", async () => {
  const { readFile } = await import("node:fs/promises");
  const technicalPage = await readFile(new URL("./technical-page.tsx", import.meta.url), "utf8");
  const timeline = await readFile(new URL("../../../../../../../reference-implementation/vendor/operator-ui/src/components/timeline-view.tsx", import.meta.url), "utf8");
  assert.match(technicalPage, /data-sync-timeline=""[\s\S]*?<TimelineView/);
  assert.equal(timeline.split("max-sm:group-data-[sync-timeline]/sync-timeline:grid-cols-[minmax(0,1fr)_fit-content(45%)]").length - 1, 2);
  assert.equal(timeline.split("max-sm:group-data-[sync-timeline]/sync-timeline:text-right").length - 1, 2);
});
