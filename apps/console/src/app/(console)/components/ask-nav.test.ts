// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AskNavProvider, useAskNavItems } from "./ask-nav.tsx";

function Items() {
	return createElement("pre", null, JSON.stringify(useAskNavItems() ?? null));
}

const render = (enabled: boolean) =>
	renderToStaticMarkup(
		// biome-ignore lint/correctness/noChildrenProp: `children` is a required prop of the provider, and this is a .ts file
		createElement(AskNavProvider, { children: createElement(Items), enabled }),
	);

test("when Ask is on the shell gets one nav entry: Ask, tagged Experimental, at /ask", () => {
	assert.match(
		render(true),
		/\[\{(?=.*&quot;href&quot;:&quot;\/ask&quot;)(?=.*&quot;label&quot;:&quot;Ask&quot;)(?=.*&quot;tag&quot;:&quot;Experimental&quot;).*\}\]/,
	);
});

test("when Ask is off the shell gets no extra entry", () => {
	assert.match(render(false), />null</);
});
