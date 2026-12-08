// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { RunReport } from "./page.ts";

/**
 * What is wrong with a finished browser run, in words for the person running it. An empty list means every question
 * that was asked got an answered exchange. A run that asked nothing, asked fewer questions than requested, or ended any
 * exchange without an answer is not a pass.
 */
export function journeyProblems(report: Pick<RunReport, "exchanges">, questions: readonly string[]): string[] {
	const problems: string[] = [];
	if (questions.length === 0) problems.push("no question was requested");
	if (report.exchanges.length !== questions.length) {
		problems.push(`expected ${questions.length} exchange(s), got ${report.exchanges.length}`);
	}
	for (const [index, exchange] of report.exchanges.entries()) {
		if (exchange.status === "answered") continue;
		problems.push(
			`Q${index + 1} ended "${exchange.status}"${exchange.message ? `: ${exchange.message}` : ""}`,
		);
	}
	return problems;
}
