// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

function must<T>(value: T | null | undefined): T {
	assert.ok(value != null);
	return value;
}

const dom = new JSDOM(
	"<!doctype html><html><body><div id='viewer'></div><div id='react'></div></body></html>",
	{ url: "http://localhost/", pretendToBeVisual: true },
);
for (const key of [
	"window",
	"document",
	"navigator",
	"HTMLElement",
	"HTMLImageElement",
	"HTMLVideoElement",
	"HTMLInputElement",
	"HTMLTextAreaElement",
	"Element",
	"Node",
	"Event",
	"MutationObserver",
	"AbortController",
	"CustomEvent",
	"getComputedStyle",
] as const) {
	Object.defineProperty(globalThis, key, {
		configurable: true,
		value: dom.window[key],
	});
}
let frameId = 0;
const frames = new Map<number, FrameRequestCallback>();
Object.assign(globalThis, {
	React,
	self: dom.window,
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame: (fn: FrameRequestCallback) => {
		frames.set(++frameId, fn);
		return frameId;
	},
	cancelAnimationFrame: (id: number) => frames.delete(id),
});
dom.window.matchMedia = (media: string) =>
	({
		media,
		matches: false,
		addEventListener() {},
		removeEventListener() {},
		addListener() {},
		removeListener() {},
	}) as unknown as MediaQueryList;
const sent: number[] = [];
let image: HTMLImageElement;
class FakeNeko {
	$el = document.createElement("div");
	control = {
		keyDown: (key: number) => sent.push(key),
		keyUp: () => {},
		request: () => {},
	};
	state = { connection: {} };
	$mount(node: Element) {
		this.$el.className = "neko-container";
		image = document.createElement("img");
		image.src = "A";
		installDecode(image);
		this.$el.append(image);
		node.append(this.$el);
	}
	async setUrl() {}
	async login() {}
	connect() {}
	$destroy() {}
}
mock.module("@demodesk/neko", { defaultExport: FakeNeko });
mock.module("server-only", { namedExports: {} });
let client: typeof import("./neko-client.ts");
let viewer: typeof import("./stream-viewer.tsx");
let root: import("react-dom/client").Root;
let session = {} as Parameters<
	typeof import("./stream-viewer.tsx").usePictureIsLive
>[1];
let streamLive = true;
let backend: "neko" | "cdp" = "neko";
let sessionId: string | null = null;
function Notice() {
	const { pictureStalled, pictureUnsupported, pictureSeen } = viewer.useStreamPictureState(streamLive ? "live" : "connecting", session, backend, sessionId);
	return React.createElement(React.Fragment, null, React.createElement(viewer.StatusDot, { pictureSeen, pictureStalled, pictureUnsupported, status: { display: streamLive ? "live" : "connecting" } as Parameters<typeof viewer.StatusDot>[0]["status"] }), React.createElement(viewer.PictureStalledNotice, {
		error: null,
		pictureSeen,
		pictureStalled,
		pictureUnsupported,
		onStop() {},
	}));
}
const flush = async () => {
	await Promise.resolve();
	await Promise.resolve();
};
let pending: { at: number; resolve: () => void; image: HTMLImageElement }[] =
	[];
let now = 0;
function installDecode(img: HTMLImageElement) {
	img.decode = () =>
		new Promise<void>((resolve) =>
			pending.push({ at: now + 80, resolve, image: img }),
		);
}
async function advance(ms: number) {
	now += ms;
	const due = pending.filter((job) => job.at <= now);
	pending = pending.filter((job) => job.at > now);
	for (const job of due) job.resolve();
	await React.act(flush);
	await paint();
	await paint();
}
async function paint() {
	await React.act(async () => {
		const callbacks = [...frames.values()];
		frames.clear();
		for (const callback of callbacks) callback(now);
		await flush();
	});
}
const waiting = () =>
	dom.window.document.querySelector('[data-slot="stalled-veil"]')
		?.textContent ?? "";
const statusText = () => document.querySelector('[role="status"]')?.textContent ?? "";
const key = () => client.dispatchNekoKeysymForAdapter(65);

test.before(async () => {
	const { createRoot } = await import("react-dom/client");
	client = await import("./neko-client.ts");
	viewer = await import("./stream-viewer.tsx");
	root = createRoot(must(document.getElementById("react")));
});
test.beforeEach(async () => {
	pending = [];
	streamLive = true;
	backend = "neko";
	sessionId = null;
	frames.clear();
	now = 0;
	sent.length = 0;
	session = {} as typeof session;
	Object.defineProperty(document, "hidden", {
		configurable: true,
		value: false,
	});
	await client.startNeko(must(document.getElementById("viewer")), {
		serverPath: "/",
		statusPath: null,
	});
	await React.act(async () => {
		root.render(React.createElement(Notice));
	});
});
test.afterEach(async () => {
	await React.act(async () => {
		root.render(null);
	});
	client.stopNeko(must(document.getElementById("viewer")));
});
test.after(async () => {
	await React.act(async () => root.unmount());
	dom.window.close();
});

test("fast source changes keep the notice hidden and typing closed", async () => {
	await advance(80);
	assert.equal(key(), true);
	for (let frame = 0; frame < 5; frame++) {
		await React.act(async () => {
			image.src = `frame-${frame}`;
			await flush();
		});
		assert.equal(key(), false);
		assert.equal(waiting(), "");
		await advance(50);
		assert.equal(key(), false);
		assert.equal(waiting(), "");
	}
});

test("child-list replacement closes input until the new image decodes", async () => {
	await advance(80);
	assert.equal(key(), true);
	const replacement = document.createElement("img");
	replacement.src = "B";
	installDecode(replacement);
	await React.act(async () => {
		image.replaceWith(replacement);
		await flush();
	});
	assert.equal(key(), false);
	assert.equal(waiting(), "");
	await advance(80);
	assert.equal(key(), true);
	assert.equal(waiting(), "");
});

test("attaching the picture keeps typing closed until its first decode", async () => {
	assert.equal(key(), false);
	assert.equal(waiting(), "");
	await advance(80);
	assert.equal(key(), true);
	assert.equal(waiting(), "");
});

test("unmounting the picture viewer closes input", async () => {
	await advance(80);
	assert.equal(key(), true);
	await React.act(async () => {
		root.render(null);
		await flush();
	});
	assert.equal(key(), false);
});

test("a new session closes input until its own picture decodes", async () => {
	await advance(80);
	assert.equal(key(), true);
	image.dispatchEvent(new Event("load"));
	const oldDecode = must(pending[0]);
	await React.act(async () => {
		session = {} as typeof session;
		root.render(React.createElement(Notice));
		await flush();
	});
	assert.equal(key(), false);
	assert.equal(waiting(), "");
	await React.act(async () => {
		oldDecode.resolve();
		await flush();
	});
	assert.equal(key(), false);
	await advance(80);
	assert.equal(key(), true);
});

test("returning to the page waits for a new picture before typing", async () => {
	await advance(80);
	assert.equal(key(), true);
	image.dispatchEvent(new Event("load"));
	const oldDecode = must(pending[0]);
	await React.act(async () => {
		Object.defineProperty(document, "hidden", {
			configurable: true,
			value: true,
		});
		document.dispatchEvent(new Event("visibilitychange"));
		await flush();
	});
	assert.equal(key(), false);
	await React.act(async () => {
		Object.defineProperty(document, "hidden", {
			configurable: true,
			value: false,
		});
		document.dispatchEvent(new Event("visibilitychange"));
		await flush();
	});
	assert.equal(key(), false);
	assert.equal(waiting(), "");
	await React.act(async () => {
		oldDecode.resolve();
		await flush();
	});
	assert.equal(key(), false);
	await advance(80);
	assert.equal(key(), true);
});

test("a decoded image opens input on its second paint, and a newer source cancels it", async () => {
	await advance(80);
	await React.act(async () => {
		image.src = "B";
		await flush();
	});
	now += 80;
	const job = must(pending.find((item) => item.at <= now));
	await React.act(async () => {
		job.resolve();
		await flush();
	});
	assert.equal(key(), false);
	await React.act(async () => {
		image.src = "C";
		await flush();
	});
	await paint();
	assert.equal(key(), false);
	await advance(80);
	assert.equal(key(), true);
});

test("the notice appears when pictures have been quiet for four seconds", async () => {
	await advance(80);
	const clock = mock.timers;
	clock.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		// Remount so the existing quiet check uses the fake clock.
		await React.act(async () => {
			session = {} as typeof session;
			root.render(React.createElement(Notice));
			await flush();
		});
		await advance(80);
		await React.act(async () => {
			clock.tick(4000);
			await flush();
		});
		assert.match(waiting(), /Reconnecting/);
		assert.equal(statusText(), "Not live: reconnecting");
	} finally {
		clock.reset();
	}
});

test("the notice appears four seconds after connect even when no first picture arrives", async () => {
	const clock = mock.timers;
	clock.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		await React.act(async () => {
			session = {} as typeof session;
			root.render(React.createElement(Notice));
			await flush();
		});
		assert.equal(waiting(), "");
		await React.act(async () => {
			clock.tick(4000);
			await flush();
		});
		assert.match(waiting(), /Still connecting to the browser/);
	} finally {
		clock.reset();
	}
});

 test("connecting without a session shows the notice after four seconds", async () => {
  const clock = mock.timers;
  clock.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  try {
    await React.act(async () => {
      streamLive = false;
      session = null;
      root.render(React.createElement(Notice));
      await flush();
    });
    await React.act(async () => { clock.tick(4000); await flush(); });
    assert.ok(waiting().includes("Still connecting to the browser"));
  } finally { clock.reset(); }
});

test("a picture before the connecting deadline keeps the notice hidden", async () => {
	const clock = mock.timers;
	clock.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		await React.act(async () => {
			root.render(null);
			streamLive = false;
			session = null;
			root.render(React.createElement(Notice));
			await flush();
		});
		await React.act(async () => { clock.tick(3000); await flush(); });
		await React.act(async () => {
			session = {} as typeof session;
			root.render(React.createElement(Notice));
			await flush();
		});
		await advance(80);
		await React.act(async () => { clock.tick(1000); await flush(); });
		assert.equal(waiting(), "");
	} finally { clock.reset(); }
});

test("a healthy CDP stream does not show reconnecting after four seconds", async () => {
	const clock = mock.timers;
	clock.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		await React.act(async () => {
			root.render(null);
			backend = "cdp";
			session = null;
			root.render(React.createElement(Notice));
			await flush();
		});
		await React.act(async () => {
			clock.tick(4000);
			await flush();
		});
		assert.equal(waiting(), "");
		assert.equal(statusText(), "Live");
	} finally {
		clock.reset();
	}
});

test("the first session id keeps the connect deadline", async () => {
	const clock = mock.timers;
	clock.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		await React.act(async () => {
			root.render(null);
			sessionId = null;
			root.render(React.createElement(Notice));
			await flush();
		});
		await React.act(async () => {
			clock.tick(3500);
			await flush();
		});
		await React.act(async () => {
			sessionId = "first";
			session = {} as typeof session;
			root.render(React.createElement(Notice));
			await flush();
		});
		await React.act(async () => {
			clock.tick(500);
			await flush();
		});
		assert.ok(waiting().includes("Still connecting to the browser"));
		await React.act(async () => {
			clock.tick(1000);
			session = {} as typeof session;
			root.render(React.createElement(Notice));
			await flush();
		});
		assert.ok(waiting().includes("Still connecting to the browser"));
	} finally {
		clock.reset();
	}
});

test("replacement session gets a fresh deadline but a media swap does not", async () => {
	const clock = mock.timers;
	clock.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		await React.act(async () => {
			root.render(null);
			sessionId = "first";
			root.render(React.createElement(Notice));
			await flush();
		});
		await React.act(async () => {
			clock.tick(3500);
			await flush();
		});
		await React.act(async () => {
			sessionId = "second";
			session = {} as typeof session;
			root.render(React.createElement(Notice));
			await flush();
		});
		await React.act(async () => {
			clock.tick(500);
			await flush();
		});
		assert.equal(waiting(), "");
		await React.act(async () => {
			clock.tick(3000);
			session = {} as typeof session;
			root.render(React.createElement(Notice));
			await flush();
		});
		await React.act(async () => {
			clock.tick(500);
			await flush();
		});
		assert.ok(waiting().includes("Still connecting to the browser"));
		assert.equal(statusText(), "Still connecting to the browser");
	} finally {
		clock.reset();
	}
});

test("a replacement session forgets the previous picture", async () => {
	const clock = mock.timers;
	clock.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	try {
		await React.act(async () => {
			root.render(null);
			sessionId = "first";
			root.render(React.createElement(Notice));
			await flush();
		});
		await advance(80);
		await React.act(async () => {
			sessionId = "second";
			session = {} as typeof session;
			root.render(React.createElement(Notice));
			await flush();
		});
		await React.act(async () => {
			clock.tick(4000);
			await flush();
		});
		assert.ok(waiting().includes("Still connecting to the browser"));
		assert.equal(statusText(), "Still connecting to the browser");
	} finally {
		clock.reset();
	}
});

// A status mark never stands without words: the dot is drawn only beside its visible word.
test("a live stream shows no unlabelled dot; a state with a word keeps its dot", async () => {
	const { renderToStaticMarkup } = await import("react-dom/server");
	const draw = (display: string) =>
		renderToStaticMarkup(React.createElement(viewer.StatusDot, { pictureSeen: true, pictureStalled: false, pictureUnsupported: false, status: { display } as Parameters<typeof viewer.StatusDot>[0]["status"] }));
	const live = draw("live");
	assert.doesNotMatch(live, /inline-block h-2 w-2/);
	assert.match(live, /role="status"/, "the state is still announced");
	const trouble = draw("trouble");
	assert.match(trouble, /inline-block h-2 w-2/);
	assert.match(trouble, /Not connected/);
});

// A browser that cannot be reached has its cause said once, in the notice. The status beside it says only the state,
// or a screen reader reads "Couldn't reach the browser" twice (the status and the notice are both announced).
test("a lost browser is announced as not connected, and its cause only by the notice", async () => {
	const { renderToStaticMarkup } = await import("react-dom/server");
	const { COULDNT_REACH_BROWSER } = await import("./browser-trouble-words.ts");
	const status = { display: "trouble", troubleMessage: COULDNT_REACH_BROWSER } as Parameters<typeof viewer.StatusDot>[0]["status"];
	const dot = new JSDOM(renderToStaticMarkup(React.createElement(viewer.StatusDot, { pictureSeen: false, pictureStalled: false, pictureUnsupported: false, status }))).window.document;
	assert.equal(dot.querySelector('[role="status"]')?.textContent, "Not connected");
	assert.equal(dot.body.textContent?.includes(COULDNT_REACH_BROWSER.replace(/\.$/, "")), false, "the cause is not in the status");
});
