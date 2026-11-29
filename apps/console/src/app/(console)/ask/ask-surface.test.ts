// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The Ask page's assembly: the thread, the model seam, the real console MCP
 * handler behind the browser's fetch, and what happens when the session ends.
 * The record server is a stub; everything between the composer and it is the
 * production path.
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM('<!doctype html><div id="root"></div>', {
	pretendToBeVisual: true,
	url: "http://console.test/ask",
});
const win = dom.window as unknown as Window & typeof globalThis;
for (const key of [
	"window",
	"document",
	"navigator",
	"HTMLElement",
	"HTMLTextAreaElement",
	"Node",
	"MutationObserver",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"Element",
	"SVGElement",
	"Event",
	"KeyboardEvent",
	"CustomEvent",
] as const) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		value: (win as never)[key],
		writable: true,
	});
}
Object.assign(globalThis, {
	IS_REACT_ACT_ENVIRONMENT: true,
	ResizeObserver: class {
		disconnect() {}
		observe() {}
		unobserve() {}
	},
});

const realFetch = globalThis.fetch;
after(() => {
	globalThis.fetch = realFetch;
	dom.window.close();
});

// Loaded after the fake browser exists: react-dom and assistant-ui look at `window` when they load.
async function load() {
	const React = await import("react");
	const { createRoot } = await import("react-dom/client");
	const { AskSurface } = await import("./ask-surface.tsx");
	const { handleConsoleMcp } = await import(
		"../../../lib/ask/mcp/console-mcp-handler.ts"
	);
	const { createScriptedModel } = await import(
		"../../../lib/ask/harness/testing/scripted-model.ts"
	);
	const { noModelProvider } = await import(
		"../../../lib/ask/model-provider.ts"
	);
	return {
		AskSurface,
		React,
		createRoot,
		createScriptedModel,
		handleConsoleMcp,
		noModelProvider,
	};
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (body: unknown) =>
	new Response(JSON.stringify(body), {
		headers: { "content-type": "application/json" },
	});

async function mount(
	providerFor: (
		m: Awaited<ReturnType<typeof load>>,
	) => import("../../../lib/ask/model-provider.ts").AskModelProvider,
) {
	const m = await load();
	const container = document.createElement("div");
	document.body.append(container);
	const root = m.createRoot(container);
	await m.React.act(async () => {
		root.render(
			m.React.createElement(m.AskSurface, { provider: providerFor(m) }),
		);
	});
	const input = () =>
		container.querySelector("textarea[aria-label]") as HTMLTextAreaElement;
	return {
		container,
		input,
		m,
		text: () => container.textContent ?? "",
		/** Sends a question and waits (in 10 ms steps) until the page shows `until`. */
		async ask(question: string, until: RegExp) {
			await m.React.act(async () => {
				const setter = Object.getOwnPropertyDescriptor(
					win.HTMLTextAreaElement.prototype,
					"value",
				)?.set;
				setter?.call(input(), question);
				input().dispatchEvent(new win.Event("input", { bubbles: true }));
			});
			const send = [...container.querySelectorAll("button")].find(
				(b) => b.textContent === "Send",
			);
			assert.ok(send, "Send button");
			await m.React.act(async () => {
				send.click();
			});
			for (
				let waited = 0;
				waited < 3000 && !until.test(container.textContent ?? "");
				waited += 10
			) {
				await m.React.act(async () => {
					await sleep(10);
				});
			}
		},
		unmount: () => m.React.act(async () => root.unmount()),
	};
}

test("with no model the thread says so, offers Settings and does not take a question", async () => {
	const ui = await mount((m) => m.noModelProvider);
	assert.match(ui.text(), /Ask needs a model on this device\./);
	const link = [...ui.container.querySelectorAll("a")].find(
		(a) => a.textContent === "Choose one in Settings",
	);
	assert.equal(link?.getAttribute("href"), "/settings");
	assert.equal(ui.input().disabled, true);
	assert.match(ui.text(), /Chats aren't saved\./);
	assert.equal(ui.container.querySelector("[data-ask-answer]"), null);
	await ui.unmount();
});

// The browser's fetch goes to the real console MCP handler; its reads go to a stub record server.
function consoleWorld(m: Awaited<ReturnType<typeof load>>) {
	const world = {
		session: true,
		tokenMints: 0,
		requests: [] as { credentials?: RequestCredentials; url: string }[],
	};
	globalThis.fetch = (async (
		input: string | URL | Request,
		init?: RequestInit,
	) => {
		const url = new URL(input.toString(), "http://console.test");
		if (url.pathname === "/v1/search") {
			return json({
				hits: [
					{
						connection_id: "cin_a",
						connector_key: "amazon",
						display_name: "Amazon",
						id: "o1",
						record_key: "o1",
						stream: "orders",
						title: "Melitta filters",
					},
					{
						connection_id: "cin_a",
						connector_key: "amazon",
						display_name: "Amazon",
						id: "o2",
						record_key: "o2",
						stream: "orders",
						title: "Chemex filters",
					},
				],
				object: "list",
			});
		}
		if (url.pathname !== "/api/ask/mcp") {
			return new Response("{}", { status: 404 });
		}
		world.requests.push({ credentials: init?.credentials, url: url.pathname });
		return m.handleConsoleMcp(
			new Request(url, {
				...init,
				headers: {
					...(init?.headers as Record<string, string>),
					host: "console.test",
					origin: "http://console.test",
				},
			}),
			{
				getOwnerToken: async () => {
					world.tokenMints += 1;
					return "owner-bearer-held-server-side";
				},
				hasOwnerSession: async () => world.session,
				isAllowedHost: (host) => host === "console.test",
				rsUrl: "http://rs.test",
			},
		);
	}) as typeof fetch;
	return world;
}

test("a question goes through the real console MCP handler and the answer shows its records", async () => {
	let world: ReturnType<typeof consoleWorld> | undefined;
	const ui = await mount((m) => {
		world = consoleWorld(m);
		const scripted = m.createScriptedModel((input) =>
			input.messages.at(-1)?.role === "tool"
				? { text: ["You bought two things."] }
				: { calls: [{ arguments: { q: "coffee filters" }, name: "search" }] },
		);
		const state = ready(scripted.model);
		return { getModel: () => state };
	});
	await ui.ask("Which coffee filters did I buy?", /You bought two things\./);

	assert.match(ui.text(), /You bought two things\./);
	assert.ok(
		ui.container.querySelector('[data-ask-step="search"]'),
		"the search step is shown",
	);
	const rows = [...ui.container.querySelectorAll("button[aria-haspopup]")].map(
		(a) => a.textContent ?? "",
	);
	assert.ok(
		rows.some((r) => r.includes("Melitta filters")) &&
			rows.some((r) => r.includes("Chemex filters")),
	);
	assert.ok(
		world && world.requests.length >= 3,
		"initialize, tools/list and tools/call reached the handler",
	);
	assert.ok(world.requests.every((r) => r.credentials === "same-origin"));
	assert.ok(world.tokenMints > 0, "the handler minted the bearer server-side");
	assert.doesNotMatch(ui.text(), /owner-bearer/);
	await ui.unmount();
});

test("when the session ends the thread is cleared and the page offers sign-in", async () => {
	let world: ReturnType<typeof consoleWorld> | undefined;
	const ui = await mount((m) => {
		world = consoleWorld(m);
		const scripted = m.createScriptedModel((input) =>
			input.messages.at(-1)?.role === "tool"
				? { text: ["You bought two things."] }
				: { calls: [{ arguments: { q: "coffee filters" }, name: "search" }] },
		);
		const state = ready(scripted.model);
		return { getModel: () => state };
	});
	await ui.ask("Which coffee filters did I buy?", /You bought two things\./);
	assert.match(ui.text(), /You bought two things\./);

	assert.ok(world);
	world.session = false;
	await ui.ask("And the price?", /access ended/);

	assert.doesNotMatch(
		ui.text(),
		/You bought two things\./,
		"earlier answers are gone",
	);
	assert.equal(ui.container.querySelector("[data-ask-answer]"), null);
	assert.match(ui.text(), /Ask's access ended\. Sign in again to keep going\./);
	const link = [...ui.container.querySelectorAll("a")].find(
		(a) => a.textContent === "Sign in again to keep going.",
	);
	assert.equal(link?.getAttribute("href"), "/owner/login?return_to=%2Fask");
	assert.equal(ui.input().disabled, true);
	await ui.unmount();
});

// One stable state object per provider: a new one would start a new conversation.
function ready(model: import("../../../lib/ask/harness/types.ts").Model) {
	return { model, settings: { thinking: false }, status: "ready" as const };
}
