// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Profiler } from "react";
import { createRoot } from "react-dom/client";
import { AskThread } from "../../src/components/ask/ask-thread.tsx";
import { createEngineModelProvider } from "../../src/lib/ask/engine/index.ts";
import { createWebgllmHost } from "../../src/lib/ask/engine/engine-host.ts";
import type { ChatRequest } from "../../src/lib/ask/engine/engine-types.ts";
import { DEFAULT_MODEL_ID } from "../../src/lib/ask/engine/models.ts";
import { createAskHarness } from "../../src/lib/ask/harness/harness.ts";
import type { Model, ModelSettings, Usage } from "../../src/lib/ask/harness/types.ts";
import { DATACONNECT_READ_TOOL_NAMES } from "../../src/lib/ask/records/read-tool-names.ts";
import "../../src/app/globals.css";

async function prepare(settings: Partial<ModelSettings>) {
	const host = createWebgllmHost();
	const requests: ChatRequest[] = [];
	const chat = host.chat;
	host.chat = (request, signal) => {
		requests.push(request);
		const seeded = { ...request, seed: 42 };
		return chat(seeded, signal);
	};
	const provider = createEngineModelProvider(host);
	const start = performance.now();
	await provider.refresh();
	const snapshot = provider.getSnapshot();
	if (snapshot.device?.report.backend !== "webgpu" && snapshot.device?.report.backend !== "webgl2-gpu") {
		throw new Error(`Hardware GPU unavailable: ${JSON.stringify(snapshot.device)}`);
	}
	const id = DEFAULT_MODEL_ID;
	provider.setSettings(id, settings);
	let verifyingAt: number | undefined;
	const unsubscribe = provider.subscribe(() => {
		if (provider.getSnapshot().statuses[id]?.kind === "verifying") verifyingAt ??= performance.now();
	});
	const beforeDownload = performance.now();
	const cached = snapshot.statuses[id]?.kind === "on-device";
	if (!cached) await provider.download(id);
	unsubscribe();
	const beforeLoad = performance.now();
	await provider.load();
	const loaded = performance.now();
	const ready = provider.getModel();
	if (ready.status !== "ready") throw new Error(JSON.stringify(provider.getSnapshot().statuses[id]));

	const turns: { usage: Usage; stats: ReturnType<typeof provider.getSnapshot>["lastTurn"] }[] = [];
	let streaming = false;
	let streamCommits = 0;
	let commits = 0;
	const model: Model = {
		name: ready.model.name,
		async *generate(input) {
			streaming = true;
			try {
				for await (const event of ready.model.generate(input)) {
					if (event.type === "done") turns.push({ usage: event.usage ?? {}, stats: provider.getSnapshot().lastTurn });
					yield event;
				}
			} finally {
				streaming = false;
			}
		},
	};
	const harness = createAskHarness({
		model,
		fallbackReadToolNames: DATACONNECT_READ_TOOL_NAMES,
		settings: () => provider.getSettings(id),
		transport: { fetch: (url, init) => fetch(url, init), url: "/mcp" },
	});
	const longTasks: PerformanceEntry[] = [];
	const observer = new PerformanceObserver((list) => longTasks.push(...list.getEntries()));
	observer.observe({ type: "longtask" });
	const root = createRoot(document.body.appendChild(document.createElement("main")));
	root.render(
		<Profiler id="Chat" onRender={() => { commits++; if (streaming) streamCommits++; }}>
			<AskThread harness={harness} />
		</Profiler>,
	);

	function nextAnswer() {
		const startIndex = harness.exchanges.length;
		const since = performance.now();
		const initialCommits = commits;
		const initialStreamCommits = streamCommits;
		const initialTurns = turns.length;
		const requestStart = requests.length;
		return new Promise((resolve) => {
			const stop = harness.subscribe(() => {
				const exchange = harness.exchanges[startIndex];
				if (!exchange || exchange.status === "running") return;
				stop();
				requestAnimationFrame(() => requestAnimationFrame(() => {
					longTasks.push(...observer.takeRecords());
					const tasks = longTasks.filter(t => t.startTime >= since);
					resolve({
						question: exchange.question, status: exchange.status, detail: exchange.detail,
						answer: exchange.parts.filter(p => p.type === "text").map(p => p.text).join(" "),
						details: exchange.details, turns: turns.slice(initialTurns),
						requests: requests.slice(requestStart),
						reasoning: exchange.parts.filter(p => p.type === "reasoning").map(p => p.text),
						answerParts: exchange.parts.filter(p => p.type === "text").map(p => p.text),
						tools: exchange.parts.filter(p => p.type === "tool").map(p => ({
							name: p.name, ms: p.durationMs, failed: p.isError, chars: p.shownChars,
						})),
						commits: commits - initialCommits, streamingCommits: streamCommits - initialStreamCommits,
						longTasks: tasks.map(t => Math.round(t.duration)),
					});
				}));
			});
		});
	}
	Object.assign(window, { nextAnswer });
	return {
		device: snapshot.device, cached, settings: provider.getSettings(id),
		checkMs: beforeDownload - start,
		downloadMs: cached ? 0 : (verifyingAt ?? beforeLoad) - beforeDownload,
		verifyMs: verifyingAt === undefined ? 0 : beforeLoad - verifyingAt,
		loadMs: loaded - beforeLoad,
	};
}

export type PrepareBenchmark = typeof prepare;
Object.assign(window, { prepareBenchmark: prepare });
