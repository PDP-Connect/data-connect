// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Page } from "playwright-core";
import type { PrepareBenchmark } from "./benchmark.tsx";

type BenchWindow = Window & {
	prepareBenchmark: PrepareBenchmark;
	nextAnswer: () => Promise<unknown>;
	pendingAnswer: Promise<unknown>;
};

export async function runBenchmark(
	page: Page,
	questions: string[],
	thinking: boolean | undefined,
	shortTools: boolean,
) {
	const settings = {
		...(shortTools ? { toolDescriptionMode: "short" as const } : {}),
		...(thinking === undefined ? {} : { thinking }),
	};
	for (const phase of ["cold", "warm"]) {
		if (phase === "warm") await page.reload();
		await page.waitForFunction(() => typeof (window as BenchWindow).prepareBenchmark === "function");
		const setup = await page.evaluate((s) => (window as BenchWindow).prepareBenchmark(s), settings);
		if (setup.cached !== (phase === "warm")) throw new Error(`Unexpected model cache in ${phase} run`);
		console.log(JSON.stringify({ phase, setup, at: Date.now() }));
		for (const question of questions) {
			const input = page.getByRole("textbox", { name: "Message" });
			await input.fill(question);
			await page.evaluate(() => {
				const bench = window as BenchWindow;
				bench.pendingAnswer = bench.nextAnswer();
			});
			await input.press("Enter");
			const answer = await page.evaluate(() => (window as BenchWindow).pendingAnswer);
			console.log(JSON.stringify({ phase, answer, at: Date.now() }));
		}
	}
}
