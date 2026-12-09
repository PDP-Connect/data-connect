// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

Object.assign(globalThis, { React });
mock.module("@/app/(console)/components/recordroom-shell-with-palette.tsx", {
	namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) },
});
mock.module("./add-source-header.tsx", {
	namedExports: { AddSourceTask: ({ children }: { children: React.ReactNode }) => React.createElement("section", null, children) },
});
const boundary = import("../../data-sources/add/error.tsx");

test("a failed source setup refresh shows an error and a retry action", async () => {
	const { default: AddSourceError } = await boundary;
	const html = renderToStaticMarkup(React.createElement(AddSourceError, { retry: () => {} }));
	assert.match(html, /role="alert"/);
	assert.match(html, />Try again<\/button>/);
});
