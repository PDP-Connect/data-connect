// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import type { FakeToolResult } from "../../lib/ask/harness/testing/fake-mcp.ts";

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
	// The vendored brand-react components rely on the automatic JSX runtime, which tsx applies only to .tsx entry files.
	(globalThis as { React?: unknown }).React = React;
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
	extraProps: { onDownload?: () => Promise<boolean> } = {},
) {
	const m = await load();
	const harness = build(m);
	const { act } = m;
	const container = document.createElement("div");
	document.body.append(container);
	const root = m.createRoot(container);
	await act(async () => {
		root.render(m.createElement(m.AskThread, { harness, ...extraProps }));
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
	assert.match(ui.text(), /Chats aren’t saved\./);
	assert.match(ui.text(), /Experimental/);
	assert.match(ui.text(), /Chat is new and can be wrong\./);
	await ui.type("hi");
	await ui.click("Send");
	await ui.settle();
	assert.doesNotMatch(ui.text(), /Chats aren’t saved\./);
	assert.match(ui.text(), /Hello\./);
	await ui.unmount();
});

test("the caution sits once at the top of the thread, before the first question", async () => {
	const ui = await mount([{ text: ["One."] }, { text: ["Two."] }]);
	await ui.type("first question");
	await ui.click("Send");
	await ui.settle();
	await ui.type("second question");
	await ui.click("Send");
	await ui.settle();
	assert.match(ui.text(), /One\./);
	assert.match(ui.text(), /Two\./);
	assert.equal(ui.container.querySelectorAll("[data-ask-caution]").length, 1);
	const text = ui.text();
	assert.ok(
		text.indexOf("Chat is new and can be wrong. Check the records under each answer.") <
			text.indexOf("first question"),
	);
	await ui.unmount();
});

test("what the model writes before a tool call is in the steps, not in the answer", async () => {
	const ui = await mount([
		{
			calls: [{ arguments: { q: "filters" }, name: "search" }],
			text: ["Searching your records."],
		},
		{ text: ["You bought two things."] },
	]);
	await ui.type("Which coffee filters did I buy?");
	await ui.click("Send");
	await ui.settle(150);
	const steps = ui.container.querySelector("[data-ask-steps]");
	assert.match(steps?.textContent ?? "", /Searching your records\./);
	const answer = ui.container.querySelector("[data-ask-answer]");
	const outside = [...(answer?.children ?? [])]
		.filter((child) => child !== steps)
		.map((child) => child.textContent)
		.join(" ");
	assert.match(outside, /You bought two things\./);
	assert.doesNotMatch(outside, /Searching your records\./);
	await ui.unmount();
});

test("sending scrolls without animation for people who asked for reduced motion", async () => {
	const behaviors: Array<string | undefined> = [];
	const proto = win.HTMLElement.prototype as unknown as {
		scrollIntoView?: (options?: ScrollIntoViewOptions) => void;
	};
	proto.scrollIntoView = (options) => {
		behaviors.push(options?.behavior);
	};
	const asked: string[] = [];
	const had = Object.getOwnPropertyDescriptor(win, "matchMedia");
	const stub = (reduce: boolean) =>
		Object.defineProperty(win, "matchMedia", {
			configurable: true,
			value: (query: string) => {
				asked.push(query);
				return {
					addEventListener: () => {},
					matches: reduce && query === "(prefers-reduced-motion: reduce)",
					removeEventListener: () => {},
				};
			},
			writable: true,
		});
	try {
		stub(true);
		const reduced = await mount([{ text: ["One."] }]);
		await reduced.type("q");
		await reduced.click("Send");
		await reduced.settle();
		await reduced.unmount();
		assert.deepEqual(behaviors, ["auto"]);
		stub(false);
		const normal = await mount([{ text: ["One."] }]);
		await normal.type("q");
		await normal.click("Send");
		await normal.settle();
		await normal.unmount();
		assert.deepEqual(behaviors, ["auto", "smooth"]);
		assert.ok(asked.includes("(prefers-reduced-motion: reduce)"));
	} finally {
		if (had) Object.defineProperty(win, "matchMedia", had);
		else Reflect.deleteProperty(win, "matchMedia");
	}
});

test("sending scrolls the new question to the top of the view, and long words may break", async () => {
	const scrolled: string[] = [];
	const proto = win.HTMLElement.prototype as unknown as {
		scrollIntoView?: (options?: ScrollIntoViewOptions) => void;
	};
	proto.scrollIntoView = function (this: HTMLElement, options) {
		scrolled.push(`${this.textContent}|${options?.block}`);
	};
	const ui = await mount([{ text: ["One."] }, { text: ["Two."] }]);
	await ui.type("first question");
	await ui.click("Send");
	await ui.settle();
	await ui.type("second question");
	await ui.click("Send");
	await ui.settle();
	assert.ok(scrolled.some((entry) => entry === "second question|start"));
	const viewport = ui.container.querySelector("[data-ask-viewport]");
	assert.match(viewport?.className ?? "", /rr-g-wrap-anywhere/);
	// What the earlier turn leaves above the new question fades out once the thread has scrolled, never a sliced line.
	assert.match(viewport?.className ?? "", /data-\[scrolled\]:\[mask-image:/);
	assert.equal(
		(ui.container.querySelector("[data-ask-question]") as HTMLElement | null)
			?.style.scrollMarginTop,
		"var(--scale-20)",
	);
	await ui.unmount();
});

test("narration, a successful search, then an empty finish keeps the empty notice, the records and Try again, and the narration stays in the steps", async () => {
	const ui = await mount([
		{
			calls: [{ arguments: { q: "filters" }, name: "search" }],
			text: ["Searching your records."],
		},
		{ text: [] },
	]);
	await ui.type("Which coffee filters did I buy?");
	await ui.click("Send");
	await ui.settle(150);
	assert.match(
		ui.container.querySelector("[role=status]")?.textContent ?? "",
		/came back empty\. Here’s what I found:/i,
	);
	assert.match(ui.text(), /Melitta filters/);
	assert.ok(
		[...ui.container.querySelectorAll("button")].some(
			(b) => b.textContent === "Try again",
		),
	);
	const steps = ui.container.querySelector("[data-ask-steps]");
	assert.match(steps?.textContent ?? "", /Searching your records\./);
	const outside = [
		...(ui.container.querySelector("[data-ask-answer]")?.children ?? []),
	]
		.filter((child) => child !== steps)
		.map((child) => child.textContent)
		.join(" ");
	assert.doesNotMatch(outside, /Searching your records\./);
	await ui.unmount();
});

test("a finish with no text anywhere says the answer came back empty", async () => {
	const ui = await mount([{ text: [] }]);
	await ui.type("Anything?");
	await ui.click("Send");
	await ui.settle(150);
	assert.match(
		ui.container.querySelector("[role=status]")?.textContent ?? "",
		/came back empty/i,
	);
	await ui.unmount();
});

test("narration, a tool that failed, then an empty finish shows the empty notice, not the narration", async () => {
	const ui = await mount([
		{
			calls: [{ arguments: {}, name: "no_such_tool" }],
			text: ["Searching your records."],
		},
		{ text: [] },
	]);
	await ui.type("Anything?");
	await ui.click("Send");
	await ui.settle(150);
	assert.match(
		ui.container.querySelector("[role=status]")?.textContent ?? "",
		/came back empty/i,
	);
	const steps = ui.container.querySelector("[data-ask-steps]");
	const outside = [
		...(ui.container.querySelector("[data-ask-answer]")?.children ?? []),
	]
		.filter((child) => child !== steps)
		.map((child) => child.textContent)
		.join(" ");
	assert.doesNotMatch(outside, /Searching your records\./);
	await ui.unmount();
});

test("a tool and then a finish with no text says the answer came back empty", async () => {
	const ui = await mount([
		{ calls: [{ arguments: { q: "filters" }, name: "search" }] },
		{ text: [] },
	]);
	await ui.type("Anything?");
	await ui.click("Send");
	await ui.settle(150);
	assert.match(
		ui.container.querySelector("[role=status]")?.textContent ?? "",
		/came back empty/i,
	);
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
	const steps = ui.container.querySelector<HTMLDetailsElement>("[data-ask-steps]");
	assert.ok(steps, "one steps line");
	assert.equal(steps.open, false, "collapsed by default");
	assert.match(
		steps.querySelector("summary")?.textContent ?? "",
		/^Looked in your records · 1 step · \d\.\d s$/,
	);
	assert.equal(ui.container.querySelectorAll("[data-ask-steps]").length, 1);
	const step = ui.container.querySelector('[data-ask-step="search"]');
	assert.ok(step, "tool step is inside, shown when opened");
	assert.match(step.textContent ?? "", /Searching for "filters"/);
	assert.match(step.textContent ?? "", /2 records found/);
	assert.match(step.textContent ?? "", /"q": "filters"/);
	const rows = [
		...ui.container.querySelectorAll<HTMLElement>("button[aria-haspopup]"),
	];
	assert.equal(rows.length, 2);
	assert.match(rows[0]?.textContent ?? "", /Melitta filters/);
	assert.match(rows[0]?.textContent ?? "", /Orders · Amazon$/, "kind and source, no date");
	assert.equal(ui.container.querySelectorAll("a").length, 0);
	const details =
		ui.container.querySelector("[data-ask-details]")?.textContent ?? "";
	assert.match(
		details,
		/^40 prompt tokens \(reuse not reported\) over all steps · 10 completion tokens/,
	);
	assert.doesNotMatch(details, /steps · 1 tool calls|steps per question/);
	assert.match(details, /AI: test-engine · runs on: unknown/);
	assert.doesNotMatch(ui.text(), /\bmodel\b|LLM/i);
	await ui.unmount();
});

test("an answer's markdown is formatted, and its HTML and unsafe links are not", async () => {
	const ui = await mountWith((m) => {
		const scripted = m.createScriptedModel([
			{
				text: [
					"You bought **two** things:\n\n- Filters\n- Beans\n\n<img src=x onerror=alert(1)> [shop](https://shop.test/a) [bad](javascript:alert(1))",
				],
			},
		]);
		const fake = m.createFakeMcp({ call: () => found, tools: [lookup] });
		return m.createAskHarness({
			model: scripted.model,
			settings: () => ({ thinking: false }),
			transport: { fetch: fake.fetch, url: "/mcp" },
		});
	});
	await ui.type("go");
	await ui.click("Send");
	await ui.settle(150);
	assert.match(ui.container.querySelector("strong")?.textContent ?? "", /two/);
	assert.equal(ui.container.querySelectorAll("li").length, 2);
	assert.equal(ui.container.querySelector("img"), null);
	const links = [...ui.container.querySelectorAll("a")];
	assert.equal(links.length, 1);
	assert.equal(links[0]?.getAttribute("href"), "https://shop.test/a");
	assert.equal(links[0]?.getAttribute("rel"), "noopener noreferrer");
	assert.equal(links[0]?.getAttribute("target"), "_blank");
	assert.doesNotMatch(ui.text(), /\*\*two\*\*/);
	await ui.unmount();
});

test("a record's own text is shown as text, never as markup or links", async () => {
	const ui = await mountWith((m) => {
		const scripted = m.createScriptedModel([
			{ calls: [{ arguments: { q: "x" }, name: "search" }] },
			{ text: ["Done."] },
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
	assert.equal(ui.container.querySelectorAll("a").length, 0);
	assert.match(ui.text(), /<b>bold<\/b>/);
	await ui.unmount();
});

test("steps that run out show one line, the records found, and Try again sends the question again", async () => {
	const plan = Array.from({ length: 12 }, () => ({
		calls: [{ arguments: { q: "filters" }, name: "search" }],
	}));
	// The thirteenth turn is the last one, with no tools; it writes nothing, so the steps still "ran out".
	const ui = await mount([
		...plan,
		{ text: [] },
		{ text: ["Second time: two orders."] },
	]);
	await ui.type("Which filters?");
	await ui.click("Send");
	await ui.settle(400);
	assert.equal(ui.harness.exchanges[0]?.status, "step-cap");
	assert.match(
		ui.text(),
		/I ran out of steps before I could answer\. Here’s what I found:/,
	);
	assert.equal(ui.container.querySelectorAll("[data-ask-steps]").length, 1);
	assert.match(
		ui.container.querySelector("[data-ask-steps] summary")?.textContent ?? "",
		/^Stopped after 12 steps$/,
	);
	assert.equal(
		ui.container.querySelectorAll("button[aria-haspopup]").length,
		2,
		"each record once, not once per step",
	);
	await ui.click("Try again");
	await ui.settle(150);
	assert.equal(ui.harness.exchanges.length, 2);
	assert.equal(ui.harness.exchanges[1]?.question, "Which filters?");
	assert.match(ui.text(), /Second time: two orders\./);
	await ui.unmount();
});

test("an answer cut twice shows the text so far with a Continue button, which asks the model to go on", async () => {
	const ui = await mount([
		{ cutOff: true, text: ["First part, "] },
		{ cutOff: true, text: ["second part, "] },
		{ text: ["and the end."] },
	]);
	await ui.type("Tell me everything");
	await ui.click("Send");
	await ui.settle(150);
	assert.equal(ui.harness.exchanges[0]?.status, "cut-off");
	assert.match(ui.text(), /First part, second part,/);
	assert.match(ui.text(), /The answer was cut off\./);
	assert.doesNotMatch(ui.text(), /model settings|token limit/i);
	await ui.click("Continue");
	await ui.settle(150);
	assert.equal(ui.harness.exchanges.length, 2);
	assert.equal(ui.harness.exchanges[1]?.question, "Continue");
	assert.match(ui.text(), /and the end\./);
	assert.ok(![...ui.container.querySelectorAll("button")].some((b) => b.textContent === "Continue") || ui.harness.exchanges[1]?.status === "answered");
	await ui.unmount();
});

test("when the oldest questions leave the model’s memory the thread says so once, quietly, where it happened", async () => {
	const ui = await mountWith((m) => {
		const scripted = m.createScriptedModel((_input, index) =>
			index % 2 === 0
				? { calls: [{ arguments: { q: "x" }, name: "search" }] }
				: { text: ["ok ".repeat(200)] },
		);
		const fake = m.createFakeMcp({ call: () => found, tools: [lookup] });
		return m.createAskHarness({
			model: scripted.model,
			settings: () => ({ contextTokens: 1500, maxTokens: 200, thinking: false }),
			transport: { fetch: fake.fetch, url: "/mcp" },
		});
	});
	for (let n = 1; n <= 8; n++) {
		await ui.type(`question ${n}`);
		await ui.click("Send");
		await ui.settle(120);
	}
	const notes = ui.container.querySelectorAll("[data-ask-memory-note]");
	assert.equal(notes.length, 1, "the note appears once");
	assert.equal(notes[0]?.textContent, "Earlier messages are no longer in the model’s memory.");
	assert.equal(ui.container.querySelectorAll("[data-ask-question]").length, 8, "every question stays on screen");
	assert.doesNotMatch(ui.text(), /[Cc]lear the thread/);
	await ui.unmount();
});

test("a step cap with nothing found says so without 'Here’s what I found'", async () => {
	const plan = Array.from({ length: 12 }, () => ({
		calls: [{ arguments: { q: "none" }, name: "search" }],
	}));
	const ui = await mountWith((m) => {
		const scripted = m.createScriptedModel(plan);
		const fake = m.createFakeMcp({
			call: () => ({ content: [{ text: "0 hits", type: "text" as const }] }),
			tools: [lookup],
		});
		return m.createAskHarness({
			model: scripted.model,
			settings: () => ({ thinking: false }),
			transport: { fetch: fake.fetch, url: "/mcp" },
		});
	});
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(400);
	assert.match(ui.text(), /I ran out of steps before I could answer\./);
	assert.doesNotMatch(ui.text(), /Here’s what I found/);
	assert.ok(
		[...ui.container.querySelectorAll("button")].some(
			(b) => b.textContent === "Try again",
		),
	);
	await ui.unmount();
});

test("a question that ended for lack of the download says so and offers Download, which asks again once it is on the device", async () => {
	let downloads = 0;
	let replies = 0;
	const ui = await mountWith(
		(m) => {
			const model = {
				generate: async function* generate() {
					replies += 1;
					if (replies === 1) {
						yield {
							message: "Chat needs the download to answer.",
							source: "diagnostic" as const,
							type: "error" as const,
						};
						return;
					}
					yield { delta: "Here you go.", type: "text" as const };
					yield { type: "done" as const, usage: {} };
				},
				name: "gate",
			};
			const fake = m.createFakeMcp({ call: () => found, tools: [lookup] });
			return m.createAskHarness({
				model,
				settings: () => ({ thinking: false }),
				transport: { fetch: fake.fetch, url: "/mcp" },
			});
		},
		{
			onDownload: async () => {
				downloads += 1;
				return true;
			},
		},
	);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(100);
	assert.match(ui.text(), /Chat needs the download to answer\./);
	assert.doesNotMatch(ui.text(), /Working/);
	await ui.click("Download");
	await ui.settle(150);
	assert.equal(downloads, 1);
	assert.match(ui.text(), /Here you go\./);
	await ui.unmount();
});

test("an empty Chat composer uses the shared disabled Send button in either theme", async () => {
	const ui = await mount([]);
	const root = document.documentElement;
	const wasDark = root.classList.contains("dark");
	try {
		for (const dark of [false, true]) {
			root.classList.toggle("dark", dark);
			const send = [...ui.container.querySelectorAll("button")].find((button) => button.textContent === "Send");
			assert.ok(send?.disabled);
			assert.equal(send.dataset.slot, "button");
			assert.equal(send.dataset.tone, "filled");
			assert.ok(send.classList.contains("pdpp-btn"));
		}
	} finally {
		root.classList.toggle("dark", wasDark);
		await ui.unmount();
	}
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
	assert.match(ui.text(), /Looking at\s*Stopped\./);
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
	assert.match(ui.text(), /Chats aren’t saved\./);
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
	assert.match(copied[0] ?? "", /Step: Searching for "filters"/);
	assert.match(copied[0] ?? "", /AI test-engine/);
	assert.doesNotMatch(copied[0] ?? "", /structured|cin_a\/orders/i);
	await ui.unmount();
});

test("Details and Not right are 44px targets with text of at least 14px", async () => {
	const ui = await mount([{ text: ["One."] }]);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(150);
	const details = [...ui.container.querySelectorAll("summary")].find((node) => node.textContent === "Details");
	const notRight = [...ui.container.querySelectorAll("button")].find((node) => node.textContent === "Not right");
	assert.ok(details && notRight);
	for (const target of [details, notRight]) {
		assert.match(target.className, /\bmin-h-11\b/);
		assert.match(target.className, /\bmin-w-11\b/);
		assert.match(target.closest("div.mt-1")?.className ?? "", /\btext-sm\b/);
	}
	assert.doesNotMatch(details.closest("div.mt-1")?.className ?? "", /\btext-xs\b/);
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
	assert.match(ui.text(), /your access ended; sign in again/);
	await ui.unmount();
});

// --- the live trace -------------------------------------------------------

/** A question whose tool call stays in flight until `release()`; `fail()` makes the connection drop instead. */
async function mountTraced(
	plan: Plan,
	options: { failCall?: boolean; failBody?: string } = {},
) {
	let release: () => void = () => undefined;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const ui = await mountWith((m) => {
		const scripted = m.createScriptedModel(plan, "test-engine");
		const fake = m.createFakeMcp({
			call: async () => {
				await held;
				return found;
			},
			tools: [lookup],
		});
		const failing: typeof fake.fetch = (url, init) => {
			if ((JSON.parse(init.body) as { method?: string }).method !== "tools/call") {
				return fake.fetch(url, init);
			}
			if (options.failBody !== undefined) {
				return Promise.resolve(new Response(options.failBody, { status: 500 }));
			}
			return options.failCall
				? Promise.reject(new TypeError("Failed to fetch"))
				: fake.fetch(url, init);
		};
		return m.createAskHarness({
			model: scripted.model,
			settings: () => ({ thinking: true }),
			transport: { fetch: failing, url: "/mcp" },
		});
	});
	const trace = () =>
		ui.container.querySelector<HTMLDetailsElement>("[data-ask-steps]");
	const outside = () =>
		[...(ui.container.querySelector("[data-ask-answer]")?.children ?? [])]
			.filter((child) => child !== trace())
			.map((child) => child.textContent)
			.join(" ");
	return { ...ui, outside, release, trace };
}

const tracedPlan: Plan = [
	{
		calls: [{ arguments: { q: "filters" }, name: "search" }],
		reasoning: ["The person asks about filters, ", "so I will search."],
		text: ["Searching your records."],
	},
	{ reasoning: ["Two hits."], text: ["You bought two things."] },
];

test("while a question runs the trace is open: the model's thinking, its words, and the tool call in flight", async () => {
	const ui = await mountTraced(tracedPlan);
	await ui.type("Which coffee filters did I buy?");
	await ui.click("Send");
	await ui.settle(80);
	const trace = ui.trace();
	assert.ok(trace);
	assert.equal(trace.open, true);
	assert.match(
		trace.querySelector("[data-ask-reasoning]")?.textContent ?? "",
		/The person asks about filters, so I will search\./,
	);
	assert.match(trace.textContent ?? "", /Searching your records\./);
	const step = trace.querySelector('[data-ask-step="search"]');
	const row = step?.querySelector("summary");
	assert.match(row?.textContent ?? "", /^Searching for "filters"\d+ s$/);
	assert.equal(
		(step?.querySelector("details") as HTMLDetailsElement | null)?.open,
		false,
		"the raw call is closed until the row is tapped",
	);
	assert.equal(
		(step?.textContent ?? "").split('"q": "filters"').length - 1,
		1,
		"the arguments appear once, in the opened row",
	);
	assert.doesNotMatch(ui.outside(), /The person asks|Searching your records/);
	ui.release();
	await ui.unmount();
});

test("once answered the trace folds to its one line, opens again on tap, and the answer stays outside", async () => {
	const ui = await mountTraced(tracedPlan);
	await ui.type("Which coffee filters did I buy?");
	await ui.click("Send");
	await ui.settle(40);
	ui.release();
	await ui.settle(150);
	const trace = ui.trace();
	assert.ok(trace);
	assert.equal(trace.open, false);
	assert.match(
		trace.querySelector("summary")?.textContent ?? "",
		/^Looked in your records · 1 step · \d\.\d s$/,
	);
	assert.ok(trace.querySelector("summary > svg"), "the folded line shows it can be opened");
	assert.match(trace.querySelector("summary")?.className ?? "", /min-h-11/);
	assert.match(ui.outside(), /You bought two things\./);
	assert.doesNotMatch(ui.outside(), /The person asks|Two hits/);
	const reasoning = [...trace.querySelectorAll("[data-ask-reasoning]")].map(
		(node) => node.textContent,
	);
	assert.deepEqual(reasoning, [
		"The person asks about filters, so I will search.",
		"Two hits.",
	]);
	await ui.act(async () => {
		trace.querySelector("summary")?.click();
	});
	assert.equal(trace.open, true);
	const details = ui.container.querySelector("[data-ask-details]")?.textContent ?? "";
	assert.doesNotMatch(details, /steps · 1 tool calls/);
	assert.doesNotMatch(details, /filters|Two hits/);
	await ui.unmount();
});

test("a stopped run keeps its trace open", async () => {
	const ui = await mountTraced([
		{ hang: true, reasoning: ["Working out where to look"] },
	]);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(40);
	assert.equal(ui.trace()?.open, true);
	await ui.click("Stop");
	await ui.settle();
	assert.equal(ui.harness.exchanges[0]?.status, "stopped");
	assert.equal(ui.trace()?.open, true);
	assert.match(ui.trace()?.textContent ?? "", /Working out where to look/);
	assert.match(ui.text(), /Stopped\./);
	await ui.unmount();
});

test("a failed run keeps its trace open, shows the failed call and what the client knows, and offers Try again", async () => {
	const ui = await mountTraced(
		[{ calls: [{ arguments: { q: "filters" }, name: "search" }], reasoning: ["Look it up."] }],
		{ failCall: true },
	);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(120);
	assert.equal(ui.harness.exchanges[0]?.status, "error");
	const trace = ui.trace();
	assert.equal(trace?.open, true);
	assert.equal(trace?.querySelector("summary")?.textContent, "Stopped after 1 step");
	assert.doesNotMatch(ui.container.textContent ?? "", /Looked in your records/);
	const step = trace?.querySelector('[data-ask-step="search"]');
	assert.equal(
		step?.querySelector("[data-ask-step-outcome]")?.textContent,
		"Couldn’t read your records: DataConnect could not be reached.",
	);
	assert.match(step?.textContent ?? "", /search call: the connection failed before any reply/);
	assert.doesNotMatch(step?.textContent ?? "", /Running/);
	assert.equal(
		ui.container.querySelector("[role=status]")?.textContent,
		"Couldn’t read your records: DataConnect could not be reached.",
	);
	assert.doesNotMatch(ui.container.textContent ?? "", /did not answer the initialize/);
	assert.ok(
		[...ui.container.querySelectorAll("button")].some(
			(b) => b.textContent === "Try again",
		),
	);
	await ui.unmount();
});

test("a call that never ran is not shown as a failure", async () => {
	const ui = await mountTraced(
		[
			{
				calls: [
					{ arguments: { q: "first" }, name: "search" },
					{ arguments: { q: "second" }, name: "search" },
				],
			},
		],
		{ failCall: true },
	);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(120);
	const steps = [...ui.container.querySelectorAll('[data-ask-step="search"]')];
	assert.equal(steps.length, 2);
	assert.equal(
		steps[0]?.querySelector("[data-ask-step-outcome]")?.textContent,
		"Couldn’t read your records: DataConnect could not be reached.",
	);
	assert.equal(
		steps[1]?.querySelector("[data-ask-step-outcome]")?.textContent,
		"Not run: the question ended before this step.",
	);
	assert.match(steps[0]?.textContent ?? "", /connection failed before any reply/);
	assert.doesNotMatch(steps[1]?.textContent ?? "", /Couldn’t read your records/);
	assert.match(
		steps[1]?.querySelector("summary span span")?.parentElement?.className ?? "",
		/\bsm:flex\b/,
	);
	await ui.unmount();
});

test("a 500 row stays plain and keeps the technical reply in its Detail", async () => {
	const ui = await mountTraced(
		[{ calls: [{ arguments: { q: "filters" }, name: "search" }] }],
		{ failBody: '{"error":"PRIVATE_BODY_SENTINEL"}' },
	);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(100);
	const step = ui.trace()?.querySelector('[data-ask-step="search"]');
	assert.equal(
		step?.querySelector("summary [data-ask-step-outcome]")?.textContent,
		"Couldn’t read your records: the server had a problem.",
	);
	assert.doesNotMatch(step?.querySelector("summary")?.textContent ?? "", /search call|PRIVATE_BODY_SENTINEL/);
	assert.match(step?.textContent ?? "", /search call.*PRIVATE_BODY_SENTINEL/);
	await ui.unmount();
});

test("Copy report on a failed run carries only our failure code", async () => {
	const copied: string[] = [];
	Object.defineProperty(win.navigator, "clipboard", {
		configurable: true,
		value: { writeText: async (text: string) => void copied.push(text) },
	});
	const ui = await mountTraced(
		[{ calls: [{ arguments: { q: "filters" }, name: "search" }], reasoning: ["Look it up."] }],
		{ failCall: true },
	);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(120);
	const detail = ui.harness.exchanges[0]?.parts.find((part) => part.type === "tool");
	assert.ok(detail?.type === "tool" && detail.text?.length);
	await ui.click("Not right");
	await ui.click("Copy report");
	assert.equal(copied.length, 1);
	assert.match(copied[0] ?? "", /Detail: could_not_connect/);
	assert.doesNotMatch(copied[0] ?? "", /search call|connection failed before any reply/);
	assert.ok(detail.type === "tool" && detail.text?.includes("search call"));
	await ui.unmount();
});

test("an unknown model failure shows a plain sentence and keeps its detail in Details", async () => {
	const ui = await mountTraced([
		{ error: "provider-private failure text", errorSource: "diagnostic" },
	]);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(80);
	assert.equal(
		ui.container.querySelector("[role=status]")?.textContent,
		"Couldn’t read your records: something went wrong.",
	);
	assert.match(ui.container.querySelector("[data-ask-detail]")?.textContent ?? "", /Detail: provider-private failure text/);
	assert.doesNotMatch(ui.container.querySelector("[role=status]")?.textContent ?? "", /provider-private/);
	await ui.unmount();
});

test("a tool result that is empty is shown as empty, a failed one as failed", async () => {
	const ui = await mountWith((m) => {
		const scripted = m.createScriptedModel([
			{ calls: [{ arguments: { q: "a" }, name: "search" }, { arguments: { q: "b" }, name: "search" }] },
			{ text: ["Nothing."] },
		]);
		let n = 0;
		const fake = m.createFakeMcp({
			call: () =>
				++n === 1
					? { content: [{ text: "", type: "text" as const }] }
					: { content: [{ text: "no such stream", type: "text" as const }], isError: true },
			tools: [lookup],
		});
		return m.createAskHarness({
			model: scripted.model,
			settings: () => ({ thinking: false }),
			transport: { fetch: fake.fetch, url: "/mcp" },
		});
	});
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(150);
	const [first, second] = [
		...ui.container.querySelectorAll('[data-ask-step="search"]'),
	];
	assert.match(first?.textContent ?? "", /Nothing came back/);
	assert.doesNotMatch(first?.textContent ?? "", /Failed/);
	assert.match(
		second?.querySelector("[data-ask-step-outcome]")?.textContent ?? "",
		/Couldn’t read your records: something went wrong\./,
	);
	assert.match(second?.textContent ?? "", /no such stream/);
	await ui.unmount();
});

test("a long reasoning line wraps in the thread's column", async () => {
	const ui = await mountTraced([{ hang: true, reasoning: ["x".repeat(3000)] }]);
	await ui.type("q");
	await ui.click("Send");
	await ui.settle(40);
	const line = ui.container.querySelector<HTMLElement>("[data-ask-reasoning]");
	assert.match(line?.className ?? "", /whitespace-pre-wrap/);
	assert.match(line?.className ?? "", /break-words|\[overflow-wrap:anywhere\]/);
	assert.doesNotMatch(line?.className ?? "", /overflow-x|whitespace-nowrap|overflow-auto/);
	assert.doesNotMatch(line?.className ?? "", /italic/);
	await ui.click("Stop");
	await ui.unmount();
});

test("a latest question answered from a word search says so quietly; from a sorted read it does not", async () => {
	const searched = await mount([
		{ calls: [{ arguments: { q: "latest" }, name: "search" }] },
		{ text: ["Your latest record is a message from June."] },
	]);
	await searched.type("What is my latest record?");
	await searched.click("Send");
	await searched.settle(150);
	assert.match(
		searched.container.querySelector("[data-ask-note]")?.textContent ?? "",
		/came from a word search, not from records listed by date/,
	);
	await searched.unmount();

	const ui = await mountWith((m) => {
		const scripted = m.createScriptedModel(
			[
				{ calls: [{ arguments: { sort: "-emitted_at", stream: "orders" }, name: "query_records" }] },
				{ text: ["Your latest is the Chemex order."] },
			],
			"test-engine",
		);
		const fake = m.createFakeMcp({
			call: () => found,
			tools: [
				{
					annotations: { readOnlyHint: true },
					description: "List",
					inputSchema: { properties: { sort: { type: "string" }, stream: { type: "string" } }, required: ["stream"], type: "object" },
					name: "query_records",
				},
			],
		});
		return m.createAskHarness({
			model: scripted.model,
			settings: () => ({ thinking: false }),
			transport: { fetch: fake.fetch, url: "/mcp" },
		});
	});
	await ui.type("What is my latest record?");
	await ui.click("Send");
	await ui.settle(150);
	assert.match(ui.text(), /Chemex order/);
	assert.equal(ui.container.querySelector("[data-ask-note]"), null);
	await ui.unmount();
});

// --- the record sheet -------------------------------------------------------

const fetchTool = {
	annotations: { readOnlyHint: true },
	description: "Fetch one record",
	inputSchema: {
		additionalProperties: false,
		properties: { id: { minLength: 1, type: "string" } },
		required: ["id"],
		type: "object",
	},
	name: "fetch",
};

const orderDocument = {
	content: [{ text: "document", type: "text" as const }],
	structuredContent: {
		id: "orders:o1",
		metadata: { connection_id: "cin_a", currency: "USD" },
		text: JSON.stringify({
			item: "Melitta No. 4 100-pack",
			order_date: "Nov 12, 2026",
			price: "$8.49",
			quantity: 1,
		}),
		title: "Melitta filters",
		url: "pdpp://record/x",
	},
};

type FetchReply = (
	args: Record<string, unknown>,
	signal: AbortSignal,
) => FakeToolResult | Promise<FakeToolResult>;

async function mountRecords(fetchReply: FetchReply) {
	let fake!: ReturnType<Awaited<ReturnType<typeof load>>["createFakeMcp"]>;
	const ui = await mountWith((m) => {
		const scripted = m.createScriptedModel([
			{ calls: [{ arguments: { q: "filters" }, name: "search" }] },
			{ text: ["Two orders match."] },
		]);
		fake = m.createFakeMcp({
			call: (name, args, signal) =>
				name === "fetch" ? fetchReply(args, signal) : found,
			tools: [lookup, fetchTool],
		});
		return m.createAskHarness({
			model: scripted.model,
			settings: () => ({ thinking: false }),
			transport: { fetch: fake.fetch, url: "/mcp" },
		});
	});
	await ui.type("filters");
	await ui.click("Send");
	await ui.settle(150);
	const row = () =>
		ui.container.querySelector<HTMLElement>("button[aria-haspopup]");
	const fetchCalls = () =>
		fake.requests.filter(
			(r) =>
				r.body.method === "tools/call" &&
				(r.body.params as { name?: string })?.name === "fetch",
		);
	return {
		...ui,
		dialog: () => ui.container.querySelector('[role="dialog"]'),
		fetchCalls,
		row,
	};
}

test("tapping a row fetches that record once and shows its fields in a sheet", async () => {
	const ui = await mountRecords(() => orderDocument);
	const row = ui.row();
	assert.ok(row);
	await ui.act(async () => row.click());
	await ui.settle(80);
	assert.equal(ui.fetchCalls().length, 1);
	assert.deepEqual(
		(ui.fetchCalls()[0]?.body.params as { arguments: unknown }).arguments,
		{ id: "cin_a/orders:o1" },
	);
	const dialog = ui.dialog();
	assert.ok(dialog);
	assert.match(dialog.textContent ?? "", /Melitta filters/);
	assert.match(dialog.textContent ?? "", /Item/);
	assert.doesNotMatch(dialog.textContent ?? "", /Emitted at|Object|Z\b/);
	assert.match(dialog.textContent ?? "", /Melitta No\. 4 100-pack/);
	assert.match(dialog.textContent ?? "", /Order date/);
	assert.match(dialog.textContent ?? "", /\$8\.49/);
	assert.match(dialog.textContent ?? "", /Currency/);
	assert.doesNotMatch(dialog.textContent ?? "", /cin_a/, "handles are not listed");
	// The thread is still there underneath.
	assert.match(ui.text(), /Two orders match\./);
	// Exactly one link in the whole view: Open in Explore.
	const links = [...ui.container.querySelectorAll("a")];
	assert.equal(links.length, 1);
	assert.equal(links[0]?.textContent, "Open in Explore");
	assert.equal(
		new URL(links[0]?.getAttribute("href") ?? "", "http://x.test").searchParams.get("peek"),
		"amazon::cin_a::orders::o1",
	);
	assert.equal(links[0]?.getAttribute("target"), "_blank");
	assert.equal(links[0]?.getAttribute("rel"), "noopener noreferrer");
	// Close control is first in focus; 44px targets are set by class.
	const close = dialog.querySelector<HTMLElement>('button[aria-label="Close"]');
	assert.equal(document.activeElement, close);
	assert.match(close?.className ?? "", /size-11/);
	assert.match(links[0]?.className ?? "", /min-h-11/);
	await ui.unmount();
});

test("Escape closes the sheet and focus goes back to the row", async () => {
	const ui = await mountRecords(() => orderDocument);
	const row = ui.row();
	assert.ok(row);
	await ui.act(async () => row.click());
	await ui.settle(80);
	assert.ok(ui.dialog());
	await ui.act(async () => {
		document.activeElement?.dispatchEvent(
			new win.KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
		);
	});
	assert.equal(ui.dialog(), null);
	assert.equal(document.activeElement, row);
	await ui.unmount();
});

test("the close control closes the sheet and leaves the thread alone", async () => {
	const ui = await mountRecords(() => orderDocument);
	const row = ui.row();
	assert.ok(row);
	await ui.act(async () => row.click());
	await ui.settle(80);
	await ui.act(async () =>
		ui.dialog()?.querySelector<HTMLElement>('button[aria-label="Close"]')?.click(),
	);
	assert.equal(ui.dialog(), null);
	assert.match(ui.text(), /Two orders match\./);
	assert.equal(ui.harness.exchanges.length, 1);
	await ui.unmount();
});

test("a long value is shortened and the sheet says so", async () => {
	const ui = await mountRecords(() => ({
		content: [{ text: "document", type: "text" as const }],
		structuredContent: {
			id: "orders:o1",
			metadata: {},
			text: "w".repeat(20_000),
			title: "Melitta filters",
			url: "u",
		},
	}));
	const row = ui.row();
	assert.ok(row);
	await ui.act(async () => row.click());
	await ui.settle(80);
	const text = ui.dialog()?.textContent ?? "";
	assert.match(text, /Shortened: 6000 of 20000 characters shown\./);
	assert.ok(text.length < 6500, `sheet text is ${text.length} characters`);
	await ui.unmount();
});

test("record text in the sheet is plain text, not markup", async () => {
	const ui = await mountRecords(() => ({
		content: [{ text: "d", type: "text" as const }],
		structuredContent: {
			id: "x",
			metadata: {},
			text: JSON.stringify({ note: '<img src=x onerror=alert(1)> <a href="https://evil.test">go</a>' }),
			title: "t",
			url: "u",
		},
	}));
	const row = ui.row();
	assert.ok(row);
	await ui.act(async () => row.click());
	await ui.settle(80);
	assert.equal(ui.container.querySelector("img"), null);
	assert.match(ui.dialog()?.textContent ?? "", /<img src=x onerror=alert\(1\)>/);
	assert.equal(ui.container.querySelectorAll("a").length, 1);
	await ui.unmount();
});

test("a failed fetch shows a plain error and leaves the thread intact", async () => {
	const ui = await mountRecords(() => ({
		content: [{ text: "Error: record_not_found at /v1/streams/orders", type: "text" as const }],
		isError: true,
	}));
	const row = ui.row();
	assert.ok(row);
	await ui.act(async () => row.click());
	await ui.settle(80);
	const dialog = ui.dialog();
	assert.match(dialog?.textContent ?? "", /This record could not be opened\./);
	assert.doesNotMatch(dialog?.textContent ?? "", /record_not_found|\/v1/);
	assert.match(ui.text(), /Two orders match\./);
	assert.equal(ui.fetchCalls().length, 1);
	// The link still works so the person can try there.
	assert.equal(ui.container.querySelectorAll("a").length, 1);
	await ui.unmount();
});

test("reset() while the sheet is open closes it, even with the read still in flight", async () => {
	let release: (() => void) | undefined;
	const ui = await mountRecords(
		() =>
			new Promise((resolve) => {
				release = () => resolve(orderDocument);
			}),
	);
	const row = ui.row();
	assert.ok(row);
	await ui.act(async () => row.click());
	await ui.settle(50);
	assert.match(ui.dialog()?.textContent ?? "", /Opening…/);
	await ui.act(async () => ui.harness.reset());
	assert.equal(ui.dialog(), null);
	release?.();
	await ui.settle(50);
	assert.equal(ui.dialog(), null);
	assert.doesNotMatch(ui.text(), /Melitta No\. 4/);
	await ui.unmount();
});
