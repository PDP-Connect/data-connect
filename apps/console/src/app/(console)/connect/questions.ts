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
  const used = new Set<string>();
  let summarized = false;
  const questions: string[] = [];
  for (const source of [...sources].sort((left, right) => right.newest - left.newest)) {
    if (used.has(source.connectionId)) continue;
    used.add(source.connectionId);
    if (source.eventLastWeek && !summarized) {
      questions.push(`Summarize my ${source.label} from last week.`);
      summarized = true;
    } else {
      questions.push(`What’s new in my ${source.label}?`);
    }
    if (questions.length === 3) break;
  }
  return questions;
}
