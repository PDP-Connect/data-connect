// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Development set, part 1: the acceptance turns and the money, referent and detail cases. */

import type { ExpectedConversation } from "../turn-format.ts";
import {
  about,
  amount,
  chip,
  conversation,
  found,
  newSubject,
  NONE,
  OFF_TOPIC,
  PAT_SOURCES,
  pEvent,
  pHearthItem,
  pHearthOrder,
  pick,
  pMail,
  pNordlicht,
  qDelivery,
  qMaple,
  say,
  search,
  WHICH_ONE,
} from "./build.ts";

const FILTERS = [pHearthItem("i-1"), pHearthItem("i-2"), pHearthItem("i-3")];
const DENTIST = [pEvent("e-1"), pEvent("e-2"), pEvent("e-3")];
const NOTEBOOKS = [qMaple("q-4"), qMaple("q-5"), qMaple("q-6")];
const QUINN_FILTERS = [qMaple("q-1"), qMaple("q-2"), qMaple("q-3")];
const PENS = [qMaple("q-7"), qMaple("q-8"), qMaple("q-9")];
const GROCERIES = [qDelivery("d-1"), qDelivery("d-2"), qDelivery("d-3")];

const askFilters = () =>
  say("Which coffee filters did I buy?", search(["coffee", "filter"]), FILTERS, found(FILTERS), chip(...FILTERS));
const askGrinder = () =>
  say(
    "Which coffee grinder did I buy?",
    search(["coffee", "grinder"]),
    [pHearthItem("i-4")],
    found([pHearthItem("i-4")]),
    chip(pHearthItem("i-4"))
  );

export const CORE: ExpectedConversation[] = [
  // ── DESIGN §1, turns 1 to 5 verbatim ────────────────────────────────────────
  conversation(
    "acceptance",
    "acceptance-total-then-new-subject",
    "pat",
    askFilters(),
    say(
      "How much were they?",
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
    ),
    say(
      "When is my next dentist appointment?",
      newSubject(["dentist"], "next"),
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
    "acceptance",
    "acceptance-size-not-found",
    "pat",
    askFilters(),
    say(
      "What size were they?",
      about("detail", ["size"]),
      FILTERS,
      { count: 3, kind: "detail-not-found" },
      chip(...FILTERS),
      {
        field: null,
      }
    )
  ),
  conversation(
    "acceptance",
    "acceptance-that-one-is-which-one",
    "pat",
    askFilters(),
    say("How much was that one?", WHICH_ONE, [], { candidates: FILTERS, kind: "which-one" }, chip(...FILTERS))
  ),

  // ── a price missing on one record: the partial sentence ─────────────────────
  conversation(
    "missing-price",
    "missing-price-two-of-three",
    "quinn",
    say(
      "Which coffee filters did I buy?",
      search(["coffee", "filter"]),
      QUINN_FILTERS,
      found(QUINN_FILTERS),
      chip(...QUINN_FILTERS)
    ),
    say(
      "How much were they?",
      about("total"),
      QUINN_FILTERS,
      {
        addends: [
          amount(QUINN_FILTERS[0] as string, "price", 12.99, "USD"),
          amount(QUINN_FILTERS[1] as string, "price", 12.49, "USD"),
        ],
        kind: "partial",
        missing: [QUINN_FILTERS[2] as string],
        total: { currency: "USD", minor: 2548 },
      },
      chip(...QUINN_FILTERS)
    )
  ),
  conversation(
    "missing-price",
    "missing-price-none-of-three",
    "quinn",
    say("Which gel pens did I buy?", search(["gel", "pen"]), PENS, found(PENS), chip(...PENS)),
    say(
      "How much were they?",
      about("total"),
      PENS,
      { addends: [], kind: "partial", missing: PENS, total: null },
      chip(...PENS)
    )
  ),

  // ── amounts that must not be added ──────────────────────────────────────────
  conversation(
    "mixed-currency",
    "mixed-currency-same-stream",
    "quinn",
    say("Which notebooks did I buy?", search(["notebook"]), NOTEBOOKS, found(NOTEBOOKS), chip(...NOTEBOOKS)),
    say(
      "How much were they?",
      about("total"),
      NOTEBOOKS,
      {
        kind: "cant-add",
        listed: [
          amount(NOTEBOOKS[0] as string, "price", 8, "USD"),
          amount(NOTEBOOKS[1] as string, "price", 11, "CAD"),
          amount(NOTEBOOKS[2] as string, "price", 9.5, "USD"),
        ],
        reason: "mixed-currencies",
      },
      chip(...NOTEBOOKS)
    )
  ),
  conversation(
    "mixed-currency",
    "mixed-currency-two-sources",
    "pat",
    say(
      "Which headphones did I buy?",
      search(["headphone"]),
      [pHearthItem("i-7"), pNordlicht("n-1")],
      found([pHearthItem("i-7"), pNordlicht("n-1")]),
      chip(pHearthItem("i-7"), pNordlicht("n-1"))
    ),
    say(
      "How much were they?",
      about("total"),
      [pHearthItem("i-7"), pNordlicht("n-1")],
      {
        kind: "cant-add",
        listed: [
          amount(pHearthItem("i-7"), "unit_price", 59.99, "USD"),
          amount(pNordlicht("n-1"), "price_cents", 3900, "EUR"),
        ],
        reason: "mixed-streams",
      },
      chip(pHearthItem("i-7"), pNordlicht("n-1"))
    )
  ),
  conversation(
    "scope-refusal",
    "scope-order-total-with-item-price",
    "pat",
    say(
      "How much did I pay for the pour-over dripper set?",
      search(["pour", "over", "dripper"], "total"),
      [pHearthItem("i-5"), pHearthOrder("o-1043")],
      {
        kind: "cant-add",
        listed: [
          amount(pHearthItem("i-5"), "unit_price", 34.5, "USD"),
          amount(pHearthOrder("o-1043"), "total_cents", 5800, "USD"),
        ],
        reason: "mixed-scopes",
      },
      chip(pHearthItem("i-5"), pHearthOrder("o-1043"))
    )
  ),
  conversation(
    "scope-refusal",
    "scope-same-purchase-in-orders-and-mail",
    "pat",
    say(
      "Which receipts do I have for order 1043?",
      search(["order", "1043"]),
      [pHearthOrder("o-1043"), pMail("m-1")],
      found([pHearthOrder("o-1043"), pMail("m-1")]),
      chip(pHearthOrder("o-1043"), pMail("m-1"))
    ),
    say(
      "How much was it altogether?",
      about("total"),
      [pHearthOrder("o-1043"), pMail("m-1")],
      {
        kind: "cant-add",
        listed: [amount(pHearthOrder("o-1043"), "total_cents", 5800, "USD")],
        reason: "mixed-streams",
      },
      chip(pHearthOrder("o-1043"), pMail("m-1"))
    )
  ),
  conversation(
    "no-currency",
    "no-currency-declared-lists-amounts",
    "quinn",
    say(
      "Which grocery deliveries did I get?",
      search(["grocery", "delivery"]),
      GROCERIES,
      found(GROCERIES),
      chip(...GROCERIES)
    ),
    say(
      "How much was that all together?",
      about("total"),
      GROCERIES,
      {
        kind: "cant-add",
        listed: [
          amount(GROCERIES[0] as string, "charged_cents", 1842, null),
          amount(GROCERIES[1] as string, "charged_cents", 960, null),
          amount(GROCERIES[2] as string, "charged_cents", 1105, null),
        ],
        reason: "no-currency",
      },
      chip(...GROCERIES)
    )
  ),

  // ── "that one" ──────────────────────────────────────────────────────────────
  conversation(
    "which-one",
    "which-one-then-tap-a-card",
    "quinn",
    say("Which notebooks did I buy?", search(["notebook"]), NOTEBOOKS, found(NOTEBOOKS), chip(...NOTEBOOKS)),
    say("How much was that one?", WHICH_ONE, [], { candidates: NOTEBOOKS, kind: "which-one" }, chip(...NOTEBOOKS)),
    pick(
      NOTEBOOKS[1] as string,
      { items: [{ currency: "CAD", field: "price", handle: NOTEBOOKS[1] as string, value: 11 }], kind: "detail" },
      chip(NOTEBOOKS[1] as string)
    )
  ),
  conversation(
    "which-one",
    "which-one-appointments",
    "pat",
    say(
      "Which dentist appointments have I had or booked?",
      search(["dentist"]),
      DENTIST,
      found(DENTIST),
      chip(...DENTIST)
    ),
    say("When is that one?", WHICH_ONE, [], { candidates: DENTIST, kind: "which-one" }, chip(...DENTIST))
  ),

  // ── change of subject replaces the chip ─────────────────────────────────────
  conversation("subject-change", "subject-change-clears-old-chip", "pat", askFilters(), askGrinder()),
  conversation(
    "subject-change",
    "subject-change-followup-uses-new-subject",
    "pat",
    askFilters(),
    { ...askGrinder(), action: newSubject(["coffee", "grinder"]) },
    say(
      "How much was it?",
      about("total"),
      [pHearthItem("i-4")],
      {
        addends: [amount(pHearthItem("i-4"), "unit_price", 39.99, "USD")],
        kind: "total",
        total: { currency: "USD", minor: 3999 },
      },
      chip(pHearthItem("i-4"))
    )
  ),

  // ── details: found in a long field, and absent ──────────────────────────────
  conversation(
    "missing-detail",
    "detail-found-after-the-first-window",
    "pat",
    say("Which boots did I order?", search(["boot"]), [pMail("m-3")], found([pMail("m-3")]), chip(pMail("m-3"))),
    say(
      "What colour were they?",
      about("detail", ["colour"]),
      [pMail("m-3")],
      { items: [{ field: "body", handle: pMail("m-3"), value: "Colour: moss" }], kind: "detail" },
      chip(pMail("m-3")),
      { field: "body" }
    )
  ),
  conversation(
    "missing-detail",
    "detail-the-source-lacks",
    "pat",
    askGrinder(),
    say(
      "What voltage is it?",
      about("detail", ["voltage"]),
      [pHearthItem("i-4")],
      { count: 1, kind: "detail-not-found" },
      chip(pHearthItem("i-4")),
      {
        field: null,
      }
    )
  ),

  // ── not about records, empty results, dates, counts ─────────────────────────
  conversation(
    "off-topic",
    "off-topic-two-questions",
    "pat",
    say("What's the capital of France?", OFF_TOPIC, [], { kind: "not-about-records" }, NONE),
    say("Write me a poem about autumn", OFF_TOPIC, [], { kind: "not-about-records" }, NONE)
  ),
  conversation(
    "calendar",
    "calendar-last-appointment-is-in-the-past",
    "pat",
    say(
      "When was my last dentist appointment?",
      search(["dentist"], "newest"),
      DENTIST,
      {
        item: { field: "starts_at", handle: pEvent("e-1"), value: "2026-08-14T15:00:00Z" },
        kind: "newest-or-next",
        which: "newest",
      },
      chip(pEvent("e-1"))
    )
  ),
  conversation(
    "count",
    "count-notebooks",
    "quinn",
    say("How many notebooks did I buy?", search(["notebook"], "count"), NOTEBOOKS, found(NOTEBOOKS), chip(...NOTEBOOKS))
  ),
  conversation(
    "not-found",
    "not-found-names-the-sources-searched",
    "pat",
    say("Did I ever buy a trampoline?", search(["trampoline"]), [], { kind: "not-found", searched: PAT_SOURCES }, NONE)
  ),
];
