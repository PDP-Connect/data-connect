// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import type { WebPushSubscriptionSummary } from "../lib/ref-client.ts";

// P3 on PR #1207: the device list dated rows against the "now" read when the
// page first rendered. After a client refresh, a device used after that first
// read showed no "last used" (and a device added after it no "Added") until
// the person navigated away and back. The refresh must date rows against its
// own time.
test("a refreshed device list dates itself against the refresh time, not the first render's", async () => {
	const dom = new JSDOM("<!doctype html><body></body>", {
		url: "https://example.test",
	});
	const currentEndpoint = "https://push.example/current";
	const minuteAgo = Date.now() - 60_000;
	// The first render's clock is two days old; everything the refresh brings
	// back happened after it.
	const firstRenderNow = minuteAgo - 2 * 86_400_000;
	const refreshed = {
		endpoint: "https://push.example/fresh",
		device_label: "DataConnect browser",
		user_agent: null,
		revoked_at: null,
		created_at: new Date(minuteAgo - 3_600_000).toISOString(),
		last_used_at: new Date(minuteAgo).toISOString(),
	} as WebPushSubscriptionSummary;
	const subscription = {
		endpoint: currentEndpoint,
		unsubscribe: async () => true,
	};
	const registration = {
		update: async () => {},
		pushManager: { getSubscription: async () => subscription },
	};
	Object.assign(globalThis, {
		React,
		window: dom.window,
		document: dom.window.document,
		IS_REACT_ACT_ENVIRONMENT: true,
	});
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		value: {
			userAgent: "Chrome",
			serviceWorker: { getRegistration: async () => registration },
		},
	});
	Object.assign(dom.window, {
		isSecureContext: true,
		PushManager: class {},
		Notification: { permission: "granted" },
	});
	Object.assign(globalThis, { Notification: dom.window.Notification });
	const previousFetch = globalThis.fetch;
	globalThis.fetch = async (_url, options) =>
		options?.method === "GET"
			? Response.json({ data: [refreshed] })
			: Response.json({});
	const { createRoot } = await import("react-dom/client");
	const { WebPushSettings } = await import("./web-push-settings.tsx");
	const container = dom.window.document.createElement("div");
	dom.window.document.body.append(container);
	const root = createRoot(container);
	const button = (label: string, last = false) => {
		const buttons = [...container.querySelectorAll("button")].filter(
			(node) => node.textContent === label,
		);
		return last ? buttons.at(-1) : buttons[0];
	};
	try {
		await act(async () =>
			root.render(
				React.createElement(WebPushSettings, {
					plain: true,
					config: {
						enabled: true,
						object: "web_push_config",
						public_key: "test",
						unavailable_reason: null,
					},
					deviceZone: 0,
					deviceNow: firstRenderNow,
					subscriptions: [
						{
							endpoint: currentEndpoint,
							device_label: "This browser",
							revoked_at: null,
						} as WebPushSubscriptionSummary,
					],
				}),
			),
		);
		assert.match(container.textContent ?? "", /On for this browser/);
		// Turning this device off refreshes the device list from the server.
		await act(async () => button("Turn off")!.click());
		await act(async () => button("Turn off", true)!.click());
		// Both dates of the refreshed device are after the first render's clock,
		// so only a list that carries the refresh's own time shows them.
		assert.match(container.textContent ?? "", /Added .*last used/);
	} finally {
		await act(async () => root.unmount());
		globalThis.fetch = previousFetch;
		dom.window.close();
	}
});
