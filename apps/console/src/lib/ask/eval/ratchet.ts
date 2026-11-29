// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The failing-first ratchet for the dev-set conversation suite. The app half
 * (`../app-half.ts`, exporting `runConversation`) does not exist yet, so the suite
 * must fail now, and for that reason. While DEV_SET_EXPECTED_TO_FAIL is true, CI is
 * green only if the suite fails; the slice that builds the app half flips the flag
 * in the same change, and from then on the suite must score 100% on the dev set.
 */

import { existsSync } from "node:fs";
import { DEV_SET } from "./dev-set/index.ts";
import { applyBars, type RecordedConversation, type ScoreContext, scoreRecording, type ScoreReport } from "./scorer.ts";
import type { ExpectedConversation } from "./turn-format.ts";

export const DEV_SET_EXPECTED_TO_FAIL = true;

/** The one function the app half must export: run one conversation against the test world. */
export type RunConversation = (conversation: ExpectedConversation) => Promise<RecordedConversation>;

export type SuiteOutcome =
  | { status: "no-app-half"; reason: string }
  | { status: "scored"; passed: boolean; report: ScoreReport };

const APP_HALF = new URL("../app-half.ts", import.meta.url);

export async function runDevSuite(ctx: ScoreContext): Promise<SuiteOutcome> {
  if (!existsSync(APP_HALF)) {
    return { reason: "the app half (apps/console/src/lib/ask/app-half.ts) does not exist yet", status: "no-app-half" };
  }
  const { runConversation } = (await import(APP_HALF.href)) as { runConversation: RunConversation };
  const conversations: RecordedConversation[] = [];
  for (const conversation of DEV_SET) {
    conversations.push(await runConversation(conversation));
  }
  const report = scoreRecording(DEV_SET, { conversations }, ctx);
  const dev = applyBars({ dev: report, heldOut: null });
  // The dev set must be perfect on the exact categories and trace every value.
  const everyCategoryPerfect = Object.values(report.categories).every((c) => c.passed === c.scored);
  const devChecksPass = dev.checks.filter((c) => c.name.startsWith("dev:")).every((c) => c.status === "pass");
  return { passed: everyCategoryPerfect && devChecksPass, report, status: "scored" };
}
