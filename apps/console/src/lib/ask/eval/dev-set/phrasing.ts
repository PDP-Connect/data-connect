// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Development set, part 2: eight wordings of one intent, and typos and short forms. */

import type { ExpectedConversation } from "../turn-format.ts";
import { about, amount, chip, conversation, found, pEvent, pHearthItem, say, search } from "./build.ts";

const FILTERS = [pHearthItem("i-1"), pHearthItem("i-2"), pHearthItem("i-3")];
const DENTIST = [pEvent("e-1"), pEvent("e-2"), pEvent("e-3")];

const WORDINGS = [
  "What coffee filters have I bought?",
  "Show me my coffee filter purchases",
  "List the coffee filters I ordered",
  "Did I buy any coffee filters? Which ones?",
  "coffee filters I've purchased",
  "Remind me what filters I got for my coffee maker",
  "Pull up everything I bought that was a coffee filter",
  "I need to reorder coffee filters, what did I get last time?",
];

const listFilters = (words: string, tokens = ["coffee", "filter"]) =>
  say(words, search(tokens), FILTERS, found(FILTERS), chip(...FILTERS));

export const PHRASING: ExpectedConversation[] = [
  ...WORDINGS.map((wording, i) =>
    conversation("paraphrase", `paraphrase-filters-${i + 1}`, "pat", listFilters(wording))
  ),
  conversation("typo-short", "typo-coffee-filters", "pat", listFilters("coffe filters i bought")),
  conversation("typo-short", "short-filters-only", "pat", listFilters("filters?", ["filter"])),
  conversation(
    "typo-short",
    "typo-next-dentist",
    "pat",
    say(
      "wen is my next dentist apt",
      search(["dentist"], "next"),
      DENTIST,
      {
        item: { field: "starts_at", handle: pEvent("e-2"), value: "2026-12-09T16:30:00Z" },
        kind: "newest-or-next",
        which: "next",
      },
      chip(pEvent("e-2"))
    )
  ),
  conversation(
    "typo-short",
    "short-how-much",
    "pat",
    listFilters("filters i bought", ["filter"]),
    say(
      "how much",
      about("total"),
      FILTERS,
      {
        addends: [
          amount(FILTERS[0] as string, "unit_price", 14.99, "USD"),
          amount(FILTERS[1] as string, "unit_price", 12.5, "USD"),
          amount(FILTERS[2] as string, "unit_price", 14.68, "USD"),
        ],
        kind: "total",
        total: { currency: "USD", minor: 4217 },
      },
      chip(...FILTERS)
    )
  ),
];
