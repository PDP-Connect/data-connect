// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import AskLayout from "../../app/(console)/chat/layout.tsx";
import { isAskEnabled, whenAskEnabled } from "./ask-flag.ts";

test("Chat is off unless the deployment sets PDPP_ENABLE_CHAT=1", () => {
	assert.equal(isAskEnabled({}), false);
	assert.equal(isAskEnabled({ PDPP_ENABLE_CHAT: "0" }), false);
	assert.equal(isAskEnabled({ PDPP_ENABLE_CHAT: "true" }), false);
	assert.equal(isAskEnabled({ PDPP_ENABLE_CHAT: "1" }), true);
});

test("with Chat off the wrapped endpoint is a plain 404 and never runs the handler", async () => {
	const previous = process.env.PDPP_ENABLE_CHAT;
	let ran = 0;
	const handler = whenAskEnabled((_request: Request) => {
		ran += 1;
		return new Response("ok");
	});
	try {
		Reflect.deleteProperty(process.env, "PDPP_ENABLE_CHAT");
		const off = await handler(new Request("http://console.test/api/chat/mcp"));
		assert.equal(off.status, 404);
		assert.equal(await off.text(), "");
		assert.equal(ran, 0);

		process.env.PDPP_ENABLE_CHAT = "1";
		const on = await handler(new Request("http://console.test/api/chat/mcp"));
		assert.equal(await on.text(), "ok");
		assert.equal(ran, 1);
	} finally {
		if (previous === undefined) {
			Reflect.deleteProperty(process.env, "PDPP_ENABLE_CHAT");
		} else {
			process.env.PDPP_ENABLE_CHAT = previous;
		}
	}
});

test("with Chat off, /chat pages are a 404; with it on they render", async () => {
	const previous = process.env.PDPP_ENABLE_CHAT;
	try {
		Reflect.deleteProperty(process.env, "PDPP_ENABLE_CHAT");
		assert.throws(
			() => AskLayout({ children: "page" }),
			(error: unknown) =>
				(error as { digest?: string }).digest ===
				"NEXT_HTTP_ERROR_FALLBACK;404",
		);
		process.env.PDPP_ENABLE_CHAT = "1";
		assert.equal(AskLayout({ children: "page" }), "page");
	} finally {
		if (previous === undefined) {
			Reflect.deleteProperty(process.env, "PDPP_ENABLE_CHAT");
		} else {
			process.env.PDPP_ENABLE_CHAT = previous;
		}
	}
});
