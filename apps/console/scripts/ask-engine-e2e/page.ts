// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runs in the browser. Drives the real provider (device check, download, hash
// check, load) and the real harness against the real MCP handler, and reports
// what happened. Built and served by run.mts; not part of the app.

import { createEngineModelProvider } from "../../src/lib/ask/engine/index.ts";
import type { Exchange } from "../../src/lib/ask/harness/exchange.ts";
import { createAskHarness } from "../../src/lib/ask/harness/harness.ts";
import type {
	Model,
	ModelEvent,
	Usage,
} from "../../src/lib/ask/harness/types.ts";

export interface RunArgs {
	maxQuestions: number;
	modelUrl: string;
	questions: string[];
	sha256: string | undefined;
	thinking: boolean | undefined;
}

export interface RunReport {
	backend: string | undefined;
	device: unknown;
	downloadSamples: number;
	exchanges: Exchange[];
	statusTrail: string[];
	turns: { events: string[]; usage: Usage | undefined }[];
	turnStats: unknown[];
}

(window as unknown as { runAsk: (a: RunArgs) => Promise<RunReport> }).runAsk =
	async (args) => {
		const provider = createEngineModelProvider();
		const statusTrail: string[] = [];
		let downloadSamples = 0;
		let selectedId = "";
		const turnStats: unknown[] = [];
		let lastSeen: unknown;
		provider.subscribe(() => {
			const stats = provider.getSnapshot().lastTurn;
			if (stats && stats !== lastSeen) {
				lastSeen = stats;
				turnStats.push(stats);
			}
			const s = provider.getSnapshot().statuses[selectedId];
			if (!s) return;
			if (s.kind === "downloading") downloadSamples++;
			if (statusTrail.at(-1) !== s.kind) statusTrail.push(s.kind);
		});
		await provider.refresh();
		await provider.addCustom(args.modelUrl, args.sha256);
		selectedId = provider.getSnapshot().selectedId;
		if (args.thinking !== undefined)
			provider.setSettings(selectedId, { thinking: args.thinking });
		await provider.download(selectedId);
		await provider.load();
		const ready = provider.getModel();
		if (ready.status !== "ready") {
			const s = provider.getSnapshot().statuses[selectedId];
			throw new Error(`model not ready: ${JSON.stringify(s)}`);
		}
		const turns: RunReport["turns"] = [];
		const base: Model = ready.model;
		const model: Model = {
			name: base.name,
			async *generate(input) {
				const turn: RunReport["turns"][number] = {
					events: [],
					usage: undefined,
				};
				turns.push(turn);
				for await (const event of base.generate(
					input,
				) as AsyncIterable<ModelEvent>) {
					if (event.type === "done") turn.usage = event.usage;
					else if (event.type === "tool_call")
						turn.events.push(
							`call ${event.name} ${JSON.stringify(event.arguments)}`,
						);
					else if (event.type === "error")
						turn.events.push(`error ${event.message}`);
					else if (turn.events.at(-1)?.startsWith("text "))
						turn.events[turn.events.length - 1] += event.delta;
					else turn.events.push(`text ${event.delta}`);
					yield event;
				}
			},
		};
		const harness = createAskHarness({
			model,
			settings: () => provider.getSettings(selectedId),
			transport: {
				fetch: (url, init) => fetch(new URL(url, location.href), init),
				url: "/mcp",
			},
		});
		const exchanges: Exchange[] = [];
		for (const question of args.questions.slice(0, args.maxQuestions)) {
			let last: Exchange | undefined;
			for await (const exchange of harness.ask(question)) last = exchange;
			if (last) exchanges.push(structuredClone(last));
		}
		const device = provider.getSnapshot().device;
		await provider.release();
		return {
			backend: device?.report.backendLabel,
			device,
			downloadSamples,
			exchanges,
			statusTrail,
			turnStats,
			turns,
		};
	};
