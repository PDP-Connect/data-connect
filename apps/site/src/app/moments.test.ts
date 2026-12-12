// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The six cards of the opening are drawn from Sam's records: the sentence is the scene's, every row is the app's row for a record the
// moment names, and the figures are the scene's counts. Nothing on a card is written by hand in the site.

import assert from "node:assert/strict";
import test from "node:test";
import { SAM_MOMENTS, type SamMoment } from "../../../../e2e/scenes/scenes/site-person.ts";
import { momentViews, stageMoments } from "./moments.ts";

const messages = SAM_MOMENTS.filter((moment): moment is SamMoment => "message" in moment);

test("each card says what the scene says, with the tab, the assistant and the ask the opening gives it", async () => {
  const cards = await stageMoments();
  assert.deepEqual(cards.map((card) => [card.tab, card.who, card.ask]), [
    ["Friends", "Claude, an hour before dinner", undefined],
    ["Play", "Sam asked ChatGPT", "What should I play next?"],
    ["Money", "Sam asked ChatGPT", "What was that $412.89 Amazon charge?"],
    ["Memory", "Sam asked Claude", "Which apartment did I pick, and why?"],
    ["Your year", "Sam asked Claude", "What did my year look like?"],
    ["Work", "Sam asked ChatGPT", "Has everyone paid me for October?"],
  ]);
  assert.deepEqual(cards.map((card) => card.message), messages.map((moment) => moment.message));
  assert.deepEqual(cards.map((card) => card.sources.map((source) => source.name)), messages.map((moment) => moment.sources));
});

test("each card shows the rows its moment names, or the newest of each service; every row is of a service the card draws on", async () => {
  const views = await momentViews();
  assert.deepEqual(views.map((view) => [view.key, view.rows.length]), [
    ["friends", 3], ["play", 3], ["what-it-was", 3], ["switch-assistants", 2], ["your-year", 0], ["paid", 2],
  ]);
  for (const view of views) {
    const services = new Set(view.services.map((service) => service.connectorId));
    for (const row of view.rows) assert.ok(services.has(row.connectorId), `${view.key} shows a ${row.connectorId} row`);
  }
  const money = views.find((view) => view.key === "what-it-was")!;
  assert.deepEqual(money.rows.map((row) => row.name), ["Checking", "Queen mattress, medium firm", "Mattress protector, queen"]);
  for (const row of money.rows) assert.ok(row.name.length <= 30, `${row.name} is cut on a 390-wide phone`);
});

test("Your year has three figures, labelled in full, and no rows", async () => {
  const year = (await stageMoments()).find((card) => card.tab === "Your year")!;
  assert.deepEqual(year.stats?.map((stat) => [stat.figure, stat.unit, stat.source.id]), [
    ["412", "chats with ChatGPT", "chatgpt"], ["73", "films watched", "jellyfin"], ["640", "messages to your group chats", "groupme"],
  ]);
  assert.equal(year.rows, undefined);
  assert.equal(year.message, "The weeks you asked ChatGPT most were the weeks you watched least.");
});
