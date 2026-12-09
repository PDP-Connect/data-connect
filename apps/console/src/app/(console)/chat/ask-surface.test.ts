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
	url: "http://console.test/chat",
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
	Object.assign(globalThis, { React });
	const { createRoot } = await import("react-dom/client");
	const { AskSurface } = await import("./ask-surface.tsx");
	const { handleConsoleMcp } = await import(
		"../../../lib/ask/mcp/console-mcp-handler.ts"
	);
	const { createModelManager } = await import(
		"../../../lib/ask/engine/model-manager.ts"
	);
	const { MODELS } = await import("../../../lib/ask/engine/models.ts");
	const { createSettingsStore } = await import(
		"../../../lib/ask/engine/settings.ts"
	);
	return {
		AskSurface,
		MODELS,
		React,
		createModelManager,
		createRoot,
		createSettingsStore,
		handleConsoleMcp,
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
	) => import("../../../lib/ask/engine/index.ts").EngineModelProvider,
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
	async function compose(question: string) {
		await m.React.act(() => {
			const setter = Object.getOwnPropertyDescriptor(
				win.HTMLTextAreaElement.prototype,
				"value",
			)?.set;
			setter?.call(input(), question);
			input().dispatchEvent(new win.Event("input", { bubbles: true }));
			// Keep act open while the composer effect starts the asynchronous load.
			return Promise.resolve();
		});
	}
	return {
		compose,
		container,
		input,
		m,
		text: () => container.textContent ?? "",
		/** Sends a question and waits (in 10 ms steps) until the page shows `until`. */
		async ask(question: string, until: RegExp) {
			await compose(question);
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

/**
 * The real model manager over a fake engine: the engine's chat answers a
 * search first, then a sentence, the way the scripted model did. The download
 * waits until the test finishes it.
 */
function engineRig(
	m: Awaited<ReturnType<typeof load>>,
	options: {
		onDevice: boolean;
		verified?: boolean;
		webgl2?: boolean;
		load?: (signal: AbortSignal) => Promise<void>;
	},
) {
	const [entry] = m.MODELS;
	assert.ok(entry);
	const present = new Set<string>(options.onDevice ? [entry.engineModel] : []);
	const calls: string[] = [];
	let progress: (loaded: number, total: number) => void = () => undefined;
	let finishDownload: () => void = () => undefined;
	const storage = new Map<string, string>();
	const settings = m.createSettingsStore({
		getItem: (k) => storage.get(k) ?? null,
		setItem: (k, v) => { storage.set(k, v); },
	});
	if (options.verified && entry.sha256) {
		settings.markVerified(entry.id, { bytes: entry.sizeBytes, sha256: entry.sha256 });
	}
	const provider = m.createModelManager({
		checkedWeightCredit: async () => ({ bytes: 0 }),
		savedWeightBytes: async () => 0,
		device: {
			hashFile: async () => ({ bytes: entry.sizeBytes, sha256: entry.sha256 ?? "" }),
			probe: async () => ({
				webgl2: options.webgl2 ?? true,
				webglRenderer: "Fake GPU",
				webgpuAdapter: null,
			}),
		},
		fetchSize: async () => 0,
		freeStorageBytes: async () => undefined,
		host: {
			chat: async (request) =>
				(async function* () {
					if (request.messages.at(-1)?.role === "tool") {
						yield {
							choices: [
								{
									delta: { content: "You bought two things." },
									finish_reason: "stop",
								},
							],
						};
					} else {
						yield {
							choices: [
								{
									delta: {
										tool_calls: [
											{
												function: {
													arguments: JSON.stringify({ q: "coffee filters" }),
													name: "search",
												},
												id: "call-1",
												index: 0,
											},
										],
									},
									finish_reason: "tool_calls",
								},
							],
						};
					}
				})(),
			dispose: () => undefined,
			download: (ref, o) => {
				calls.push(`download ${ref}`);
				progress = (loaded, total) => o.onProgress({ loaded, total });
				return new Promise<void>((resolve) => {
					finishDownload = () => {
						present.add(ref);
						resolve();
					};
				});
			},
			isDownloaded: async (ref) => present.has(ref),
			load: async (ref, { signal }) => {
				calls.push(`load ${ref}`);
				await options.load?.(signal);
			},
			remove: async () => undefined,
			resetConversation: async () => undefined,
			unload: async () => undefined,
		},
		settings,
	});
	return {
		calls,
		entry,
		finishDownload: () => finishDownload(),
		progress: (loaded: number, total: number) => progress(loaded, total),
		provider,
	};
}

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
		if (url.pathname !== "/api/chat/mcp") {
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
		return engineRig(m, { onDevice: true }).provider;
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
		return engineRig(m, { onDevice: true }).provider;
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
	assert.match(ui.text(), /Chat's access ended\. Sign in again to keep going\./);
	const link = [...ui.container.querySelectorAll("a")].find(
		(a) => a.textContent === "Sign in again to keep going.",
	);
	assert.equal(link?.getAttribute("href"), "/owner/login?return_to=%2Fchat");
	assert.equal(ui.input().disabled, true);
	await ui.unmount();
});

const click = (ui: Awaited<ReturnType<typeof mount>>, label: string) => {
	const button = [...ui.container.querySelectorAll("button")].find(
		(b) => b.textContent === label,
	);
	assert.ok(button, `${label} button`);
	return ui.m.React.act(async () => {
		button.click();
	});
};

test("a model that is not on the device waits for the person: the first question shows the download prompt and nothing downloads", async () => {
	let rig: ReturnType<typeof engineRig> | undefined;
	const ui = await mount((m) => {
		consoleWorld(m);
		rig = engineRig(m, { onDevice: false });
		return rig.provider;
	});
	assert.equal(ui.input().disabled, false);
	await ui.ask("Which coffee filters did I buy?", /Download for answers on this device/);
	assert.match(ui.text(), /Download for answers on this device · 1\.05 GB/);
	assert.match(ui.text(), /Searches go to your DataConnect/);
	assert.deepEqual(rig?.calls, [], "nothing was downloaded or loaded");
	assert.doesNotMatch(ui.text(), /Working/);
	const labels = [...ui.container.querySelectorAll("button")].map((b) => b.textContent);
	assert.ok(!labels.includes("Stop"), "nothing is being worked out yet");
	const send = [...ui.container.querySelectorAll("button")].find((b) => b.textContent === "Send");
	assert.equal(send?.disabled, true, "Send waits for the choice");
	await ui.unmount();
});

test("Download shows progress, then the waiting question is answered", async () => {
	let rig: ReturnType<typeof engineRig> | undefined;
	const ui = await mount((m) => {
		consoleWorld(m);
		rig = engineRig(m, { onDevice: false });
		return rig.provider;
	});
	await ui.ask("Which coffee filters did I buy?", /Download for answers on this device/);
	await click(ui, "Download");
	await ui.m.React.act(async () => {
		rig?.progress(500_000_000, rig.entry.sizeBytes);
	});
	assert.match(ui.text(), /500 MB of 1\.05 GB/);
	assert.match(ui.text(), /Keep this page open/);
	assert.equal(
		ui.container
			.querySelector("[role=progressbar]")
			?.getAttribute("aria-valuenow"),
		"48",
	);
	await ui.m.React.act(async () => {
		rig?.finishDownload();
	});
	for (let waited = 0; waited < 3000 && !/You bought two things\./.test(ui.text()); waited += 10) {
		await ui.m.React.act(async () => {
			await sleep(10);
		});
	}
	assert.match(ui.text(), /You bought two things\./);
	assert.deepEqual(rig?.calls.map((c) => c.split(" ")[0]), ["download", "load"]);
	assert.equal(ui.container.querySelector("[data-ask-model-prompt]"), null);
	await ui.unmount();
});

test("Not now ends the waiting question with nothing downloaded", async () => {
	let rig: ReturnType<typeof engineRig> | undefined;
	const ui = await mount((m) => {
		consoleWorld(m);
		rig = engineRig(m, { onDevice: false });
		return rig.provider;
	});
	await ui.ask("Which coffee filters did I buy?", /Not now/);
	await click(ui, "Not now");
	assert.match(ui.text(), /Chat needs the download to answer\./);
	assert.equal(ui.container.querySelector("[data-ask-model-prompt]"), null);
	assert.deepEqual(rig?.calls, []);
	await ui.unmount();
});

test("a device that cannot run the model says so and offers no download", async () => {
	const ui = await mount((m) => {
		consoleWorld(m);
		return engineRig(m, { onDevice: false, webgl2: false }).provider;
	});
	await ui.ask("Which coffee filters did I buy?", /can't work out answers/);
	assert.match(ui.text(), /This device can't work out answers\./);
	assert.ok(![...ui.container.querySelectorAll("button")].some((b) => b.textContent === "Download"));
	await ui.unmount();
});

test("Model settings opens the model list in place of the thread and goes back", async () => {
	const ui = await mount((m) => {
		consoleWorld(m);
		return engineRig(m, { onDevice: false }).provider;
	});
	await click(ui, "Model settings");
	assert.match(ui.text(), /Liquid LFM3 1\.7B/);
	assert.match(ui.text(), /Nothing downloads until you tap/);
	await click(ui, "Back to Chat");
	assert.doesNotMatch(ui.text(), /Nothing downloads until you tap/);
	await ui.unmount();
});

const STOP_BUTTON = /Stop/;
const ANSWER = /You bought two things/;
const DOWNLOAD_PROMPT = /Download for answers/;
const GPU_ERROR = /GPU context lost/;
const LOAD_PROMPT = /Preparing Chat to answer/;

test("composing starts one verified local load that Send joins with Stop available", async () => {
	let finish!: () => void;
	const loading = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let rig!: ReturnType<typeof engineRig>;
	const ui = await mount((m) => {
		consoleWorld(m);
		rig = engineRig(m, { onDevice: true, verified: true, load: () => loading });
		return rig.provider;
	});
	try {
		await ui.compose(" ");
		assert.deepEqual(rig.calls, [], "opening Chat and whitespace leave the model on disk");
		await ui.compose("Which");
		assert.deepEqual(rig.calls, [`load ${rig.entry.engineModel}`]);
		await ui.ask("Which coffee filters did I buy?", STOP_BUTTON);
		assert.match(ui.text(), STOP_BUTTON);
		assert.doesNotMatch(ui.text(), DOWNLOAD_PROMPT);
		await ui.m.React.act(async () => finish());
		assert.match(ui.text(), ANSWER);
		assert.deepEqual(rig.calls, [`load ${rig.entry.engineModel}`]);
	} finally {
		await ui.unmount();
	}
});

for (const options of [{ verified: false, webgl2: true }, { verified: true, webgl2: false }]) {
	test(`typing skips the local model with verified=${options.verified}, webgl2=${options.webgl2}`, async () => {
		let rig!: ReturnType<typeof engineRig>;
		const ui = await mount((m) => {
			rig = engineRig(m, { onDevice: true, ...options });
			return rig.provider;
		});
		try {
			await ui.compose("Which coffee filters?");
			assert.deepEqual(rig.calls, []);
			assert.equal(rig.provider.getSnapshot().statuses[rig.entry.id]?.kind, "on-device");
		} finally {
			await ui.unmount();
		}
	});
}

test("a failed warm load tells the person why and Send can retry from disk", async () => {
	let fail!: (reason: Error) => void;
	let loading: Promise<void> | undefined = new Promise((_, reject) => {
		fail = reject;
	});
	let rig!: ReturnType<typeof engineRig>;
	const ui = await mount((m) => {
		consoleWorld(m);
		rig = engineRig(m, { onDevice: true, verified: true, load: async () => loading });
		return rig.provider;
	});
	try {
		await ui.compose("Which coffee");
		await ui.ask("Which coffee filters?", STOP_BUTTON);
		await ui.m.React.act(async () => fail(new Error("GPU context lost")));
		assert.match(ui.text(), GPU_ERROR);
		assert.doesNotMatch(ui.text(), DOWNLOAD_PROMPT);
		assert.equal(rig.calls.length, 1);
		loading = undefined;
		await ui.ask("Try those filters again", ANSWER);
		assert.match(ui.text(), ANSWER);
		assert.deepEqual(
			rig.calls.map((c) => c.split(" ")[0]),
			["load", "load"]
		);
	} finally {
		await ui.unmount();
	}
});

test("Stop aborts a load joined by Send and the next question can use the model", async () => {
	let aborted = false;
	const ui = await mount((m) => {
		consoleWorld(m);
		return engineRig(m, {
			onDevice: true,
			verified: true,
			load: async (signal) => {
				if (aborted) {
					return;
				}
				await new Promise<void>((_, reject) =>
					signal.addEventListener(
						"abort",
						() => {
							aborted = true;
							reject(signal.reason);
						},
						{ once: true }
					)
				);
			},
		}).provider;
	});
	try {
		await ui.ask("Which coffee filters?", LOAD_PROMPT);
		await click(ui, "Stop");
		assert.ok(aborted);
		assert.doesNotMatch(ui.text(), ANSWER);
		assert.doesNotMatch(ui.text(), DOWNLOAD_PROMPT);
		await ui.ask("Try again", ANSWER);
		assert.match(ui.text(), ANSWER);
	} finally {
		await ui.unmount();
	}
});
