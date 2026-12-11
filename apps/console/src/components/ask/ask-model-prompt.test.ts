// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AskModelPrompt } from "./ask-model-prompt.tsx";

function provider(status: unknown) {
	const snapshot = {
		entries: [
			{
				engineModel: "LiquidAI/x",
				id: "m",
				label: "Model",
				sizeBytes: 1_050_000_000,
			},
		],
		selectedId: "m",
		statuses: { m: status },
	};
	return {
		cancel() {},
		getSnapshot: () => snapshot,
		subscribe: () => () => {},
	} as never;
}

const render = (status: unknown) =>
	renderToStaticMarkup(
		createElement(AskModelPrompt, {
			onNotNow() {},
			provider: provider(status),
			waiting: true,
		}),
	);

test("the download copy gives the size once, from the model list, and the bar is the app's own", () => {
	const html = render({ kind: "downloading", loaded: 17_000_000, total: 1_100_000_000 });
	assert.match(html, /17 MB of 1\.05 GB/);
	assert.doesNotMatch(html, /1\.1 GB|<progress/);
	assert.match(html, /role="progressbar"/);
});

test("checking the download shows a full bar and no counter that starts over", () => {
	const html = render({ kind: "verifying", loaded: 17_000_000, total: 1_050_000_000 });
	assert.match(html, /Checking the download/);
	assert.doesNotMatch(html, /17 MB/);
	assert.match(html, /aria-valuenow="100"/);
});

test("checking a saved model shows hash progress and offers Cancel", () => {
	const html = render({ kind: "verifying", loaded: 1, saved: true, total: 4 });
	assert.match(html, /Checking the saved model/);
	assert.match(html, /aria-valuenow="25"/);
	assert.match(html, /Cancel/);
});

test("checking storage replaces Resume with a status and Cancel", () => {
	const html = render({ kind: "checking-storage" });
	assert.match(html, /role="status">Checking storage/);
	assert.match(html, /Cancel/);
	assert.doesNotMatch(html, /Resume download|Not now/);
});
