// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { connectQuestions, type QuestionSource } from "./questions.ts";

function candidate(connectionId: string, label: string, newest: number, eventLastWeek = false): QuestionSource {
  return { connectionId, label, newest, eventLastWeek };
}

test("duplicate rendered questions keep the newest source and the next distinct source fills the list", () => {
  const candidates = [
    candidate("tail", "trips", 2),
    candidate("same-words", "sales", 4),
    candidate("winner", "orders", 9),
    candidate("next", "receipts", 3),
    candidate("same-words", "orders", 8),
    candidate("winner", "purchases", 7),
  ];
  assert.deepEqual(connectQuestions(candidates), [
    "What’s new in my orders?",
    "What’s new in my receipts?",
    "What’s new in my trips?",
  ]);
});

test("only exact rendered text is deduplicated; the last-week question is still offered once", () => {
  assert.deepEqual(connectQuestions([
    candidate("one", "orders", 5, true),
    candidate("two", "orders", 4, true),
    candidate("three", "orders", 2, true),
    candidate("four", "trips", 1),
  ]), ["Summarize my orders from last week.", "What’s new in my orders?", "What’s new in my trips?"]);
});
