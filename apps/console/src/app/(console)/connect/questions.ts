// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
export const firstQuestions = [
  { kind: "owned_games", question: "Which of my games have I never played?" },
  { kind: "messages", question: "What did I get messages about most this month?" },
  { kind: "emails", question: "Find the receipt for my last flight." },
  { kind: "orders", question: "What did I order most recently?" },
  { kind: "transactions", question: "How much did I spend on groceries last month?" },
  { kind: "listening_history", question: "What did I listen to most this month?" },
  { kind: "activities", question: "How did my activity change this month?" },
  { kind: "repositories", question: "Which of my repositories changed most recently?" },
  { kind: "events", question: "What events do I have coming up?" },
  { kind: "bookmarks", question: "What have I saved to read recently?" },
  { kind: "videos", question: "Which videos did I watch most recently?" },
  { kind: "playlists", question: "What is in my playlists?" },
] as const;
/** Input contains only held kinds from sources this app is allowed to read. */
export function questionsForKinds(kinds: readonly string[]) {
  const held = new Set(kinds);
  return firstQuestions.filter((row) => held.has(row.kind)).slice(0, 3);
}
