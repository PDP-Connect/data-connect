// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export type QuestionSource = {
  connectionId: string;
  label: string;
  newest: number;
  eventLastWeek: boolean;
};

/** The server returns only kinds with at least two records visible to this registration. */
export function connectQuestions(sources: QuestionSource[]): string[] {
  const usedSources = new Set<string>();
  const usedQuestions = new Set<string>();
  let summarized = false;
  const questions: string[] = [];
  for (const source of [...sources].sort((left, right) => right.newest - left.newest)) {
    if (usedSources.has(source.connectionId)) continue;
    // A source contributes its newest candidate, even when another source already used its wording.
    usedSources.add(source.connectionId);
    const summarize = source.eventLastWeek && !summarized;
    const question = summarize
      ? `Summarize my ${source.label} from last week.`
      : `What’s new in my ${source.label}?`;
    if (usedQuestions.has(question)) continue;
    usedQuestions.add(question);
    questions.push(question);
    if (summarize) summarized = true;
    if (questions.length === 3) break;
  }
  return questions;
}
