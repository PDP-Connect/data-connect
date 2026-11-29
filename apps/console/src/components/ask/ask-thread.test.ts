// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM('<!doctype html><div id="root"></div>', {
	pretendToBeVisual: true,
	url: "http://localhost/",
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

// Loaded after the fake browser exists: react-dom and assistant-ui look at `window` when they load.
async function load() {
	const React = await import("react");
	const { createRoot } = await import("react-dom/client");
	const { AskThread } = await import("./ask-thread.tsx");
	const { createAskHarness } = await import("../../lib/ask/harness/harness.ts");
	const { createFakeMcp } = await import(
		"../../lib/ask/harness/testing/fake-mcp.ts"
	);
	const { createScriptedModel } = await import(
		"../../lib/ask/harness/testing/scripted-model.ts"
	);
	return {
		AskThread,
		act: React.act,
		createAskHarness,
		createFakeMcp,
		createRoot,
		createScriptedModel,
		createElement: React.createElement,
	};
}

const lookup = {
	annotations: { readOnlyHint: true },
	description: "Find things",
	inputSchema: {
		additionalProperties: false,
		properties: { q: { type: "string" } },
		required: ["q"],
		type: "object",
	},
	name: "search",
};
const found = {
	content: [{ text: "2 hits", type: "text" as const }],
	structuredContent: {
		results: [
			{
				connection_id: "cin_a",
				connector_key: "amazon",
				display_name: "Amazon",
				id: "cin_a/orders:o1",
				record_key: "o1",
				stream: "orders",
				title: "Melitta filters",
			},
			{
				connection_id: "cin_a",
				connector_key: "amazon",
				display_name: "Amazon",
				id: "cin_a/orders:o2",
				record_key: "o2",
				stream: "orders",
				title: "Chemex filters",
			},
		],
	},
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Plan = Parameters<
	Awaited<ReturnType<typeof load>>["createScriptedModel"]
>[0];

async function mountWith(
	build: (
		m: Awaited<ReturnType<typeof load>>,
	) => ReturnType<Awaited<ReturnType<typeof load>>["createAskHarness"]>,
) {
	const m = await load();
	const harness = build(m);
	const { act } = m;
	const container = document.createElement("div");
	document.body.append(container);
	const root = m.createRoot(container);
	await act(async () => {
		root.render(m.createElement(m.AskThread, { harness }));
	});
	return {
		container,
		harness,
		act,
		text: () => container.textContent ?? "",
		async type(value: string) {
			const input = container.querySelector("textarea") as HTMLTextAreaElement;
			await act(async () => {
				const setter = Object.getOwnPropertyDescriptor(
					win.HTMLTextAreaElement.prototype,
					"value",
				)?.set;
				setter?.call(input, value);
				input.dispatchEvent(new win.Event("input", { bubbles: true }));
			});
		},
		async click(label: string) {
			const button = [...container.querySelectorAll("button")].find(
				(b) => b.textContent === label,
			);
			assert.ok(button, `no button "${label}"`);
			await act(async () => {
				button.click();
			});
		},
		async settle(ms = 60) {
			await act(async () => {
				await sleep(ms);
			});
		},
		unmount: () => act(async () => root.unmount()),
	};
}

function mount(plan: Plan) {
	return mountWith((m) => {
		const scripted = m.createScriptedModel(plan, "test-engine");
		const fake = m.createFakeMcp({ call: () => found, tools: [lookup] });
		return m.createAskHarness({
			model: scripted.model,
			settings: () => ({ thinking: false }),
			transport: { fetch: fake.fetch, url: "/mcp" },
		});
	});
}

after(() => dom.window.close());

test("an empty thread says chats are not saved; sending removes it", async () => {
	const ui = await mount([{ text: ["Hello."] }]);
	assert.match(ui.text(), /Chats aren't saved\./);
	assert.match(ui.text(), /Experimental/);
	assert.match(
		ui.text(),
		/Ask is new and can be wrong\. Check the records under each answer\./,
	);
	await ui.type("hi");
	await ui.click("Send");
	await ui.settle();
	assert.doesNotMatch(ui.text(), /Chats aren't saved\./);
	assert.match(ui.text(), /Hello\./);
	await ui.unmount();
});

test("a question shows the steps, the records, the answer and the details", async () => {
	const ui = await mount([
		{ calls: [{ arguments: { q: "filters" }, name: "search" }] },
		{ text: ["You bought ", "two things."] },
	]);
	await ui.type("Which coffee filters did I buy?");
	await ui.click("Send");
	await ui.settle(150);

	assert.match(ui.text(), /Which coffee filters did I buy\?/);
	assert.match(ui.text(), /You bought two things\./);
	const step = ui.container.querySelector('[data-ask-step="search"]');
	assert.ok(step, "tool step shown");
	assert.match(step.textContent ?? "", /search/);
	assert.match(step.textContent ?? "", /"q":"filters"/);
	const links = [...ui.container.querySelectorAll("a")];
	assert.equal(links.length, 2);
	assert.match(links[0]?.textContent ?? "", /Melitta filters/);
	const peek = new URL(
		links[0]?.getAttribute("href") ?? "",
		"http://x.test",
	).searchParams.get("peek");
	assert.equal(peek, "amazon::cin_a::orders::o1");
	assert.equal(links[0]?.getAttribute("target"), "_blank");
	const details =
		ui.container.querySelector("[data-ask-details]")?.textContent ?? "";
	assert.match(
		details,
		/2 steps · 1 tool calls · 40 prompt tokens · 10 completion tokens/,
	);
	assert.match(details, /AI: test-engine/);
	assert.match(details, /12 steps per question, 6000 characters per result/);
	assert.doesNotMatch(ui.text(), /\bmodel\b|LLM/i);
	await ui.unmount();
});

test("record text is shown as text, never as markup or links", async () => {
	const ui = await mountWith((m) => {
		const scripted = m.createScriptedModel([
			{ calls: [{ arguments: { q: "x" }, name: "search" }] },
			{ text: ["<img src=x onerror=alert(1)> https://evil.test"] },
		]);
		const fake = m.createFakeMcp({
			call: () => ({
				content: [
					{ text: '<a href="https://evil.test">click</a>', type: "text" },
				],
				structuredContent: {
					results: [
						{
							connector_key: "k",
							record_key: "r",
							stream: "s",
							title: "<b>bold</b>",
						},
					],
				},
			}),
			tools: [lookup],
		});
		return m.createAskHarness({
			model: scripted.model,
			settings: () => ({ thinking: false }),
			transport: { fetch: fake.fetch, url: "/mcp" },
		});
	});
	await ui.type("go");
	await ui.click("Send");
	await ui.settle(150);
	assert.equal(ui.container.querySelector("img"), null);
	assert.equal(ui.container.querySelector("b"), null);
	assert.deepEqual(
		[...ui.container.querySelectorAll("a")].map((a) =>
			a.getAttribute("href")?.startsWith("/explore?peek="),
		),
		[true],
	);
	assert.match(ui.text(), /<b>bold<\/b>/);
	await ui.unmount();
});

test("Stop replaces Send while answering and keeps what was shown", async () => {
	const ui = await mount([{ hang: true, text: ["Looking at "] }]);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(30);
	assert.ok(
		[...ui.container.querySelectorAll("button")].some(
			(b) => b.textContent === "Stop",
		),
	);
	assert.ok(
		![...ui.container.querySelectorAll("button")].some(
			(b) => b.textContent === "Send",
		),
	);
	await ui.click("Stop");
	await ui.settle();
	assert.match(ui.text(), /Looking at/);
	assert.ok(
		[...ui.container.querySelectorAll("button")].some(
			(b) => b.textContent === "Send",
		),
	);
	assert.equal(ui.harness.exchanges[0]?.status, "stopped");
	await ui.unmount();
});

test("New chat clears the thread and the conversation", async () => {
	const ui = await mount([{ text: ["First answer."] }]);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle();
	assert.match(ui.text(), /First answer\./);
	await ui.click("New chat");
	await ui.settle();
	assert.doesNotMatch(ui.text(), /First answer\./);
	assert.match(ui.text(), /Chats aren't saved\./);
	assert.equal(ui.harness.exchanges.length, 0);
	await ui.unmount();
});

test("a reset by the host clears the thread too", async () => {
	const ui = await mount([{ text: ["Gone soon."] }]);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle();
	await ui.act(async () => ui.harness.reset());
	await ui.settle();
	assert.doesNotMatch(ui.text(), /Gone soon\./);
	await ui.unmount();
});

test("Not right marks the answer and Copy report copies it without anything secret", async () => {
	const copied: string[] = [];
	Object.defineProperty(win.navigator, "clipboard", {
		configurable: true,
		value: { writeText: async (text: string) => void copied.push(text) },
	});
	const ui = await mount([
		{ calls: [{ arguments: { q: "filters" }, name: "search" }] },
		{ text: ["Two."] },
	]);
	await ui.type("How many?");
	await ui.click("Send");
	await ui.settle(150);
	await ui.click("Not right");
	assert.match(ui.text(), /Marked as not right/);
	assert.equal(ui.harness.exchanges[0]?.marked, true);
	await ui.click("Copy report");
	assert.equal(copied.length, 1);
	assert.match(copied[0] ?? "", /Question: How many\?/);
	assert.match(copied[0] ?? "", /Step: search/);
	assert.match(copied[0] ?? "", /AI test-engine/);
	assert.doesNotMatch(copied[0] ?? "", /structured|cin_a\/orders/i);
	await ui.unmount();
});

test("an ended session says so in the thread", async () => {
	const ui = await mountWith((m) => {
		const scripted = m.createScriptedModel([{ text: ["x"] }]);
		const fake = m.createFakeMcp({ status: 401, tools: [] });
		return m.createAskHarness({
			model: scripted.model,
			settings: () => ({ thinking: false }),
			transport: { fetch: fake.fetch, url: "/mcp" },
		});
	});
	await ui.type("go");
	await ui.click("Send");
	await ui.settle(100);
	assert.match(ui.text(), /Ask's access ended/);
	await ui.unmount();
});
