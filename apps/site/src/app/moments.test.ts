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
    ["friends", 3], ["play", 3], ["what-it-was", 3], ["switch-assistants", 2], ["your-year", 0], ["paid", 3],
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

/** The app writes a date with a no-break space ("Nov\u00a08"); the tests read it as an ordinary space. */
const plain = (text: string): string => text.replace(/\u00a0/g, " ");

test("a row whose record has no time of its own shows no date and no stray separator; the others keep theirs", async () => {
  const cards = await stageMoments();
  const row = (tab: string, text: string) => {
    const found = cards.find((card) => card.tab === tab)?.rows?.find((candidate) => candidate.text === text);
    assert.ok(found, `${tab} has a row "${text}"`);
    return found;
  };
  assert.equal(row("Friends", "Maya Chen").when, "");
  assert.equal(row("Play", "Hades II").when, "");
  assert.equal(plain(row("Play", "Hades").when), "Nov 8");
  assert.equal(plain(row("Play", "Hades II, what to know before you start").when), "Oct 30");
  for (const card of cards) for (const each of card.rows ?? []) assert.doesNotMatch(each.when, /^ ·|· $|^·|·$/, `${card.tab}: "${each.when}"`);
});

test("the Work card shows both deposits and then the invoice, newest first", async () => {
  const work = (await stageMoments()).find((card) => card.tab === "Work");
  assert.deepEqual(work?.rows?.map((row) => [row.text, plain(row.when)]), [
    ["Checking", "950.00 · Oct 27"],
    ["Checking", "1,800.00 · Oct 22"],
    ["Invoice 1042, Henderson & Co., $2,400", "Oct 14"],
  ]);
});

test("an undated row follows the dated ones of its card, in the scene's order", async () => {
  const views = await momentViews();
  for (const view of views) {
    const days = view.rows.map((row) => row.day);
    const firstUndated = days.indexOf("");
    // A card that names its rows keeps its order; otherwise the undated rows come last.
    if (firstUndated >= 0 && !SAM_MOMENTS.some((moment) => moment.key === view.key && "show" in moment && moment.show)) assert.deepEqual(days.slice(firstUndated).filter((day) => day !== ""), [], view.key);
  }
});

test("every row on every stage card is the app's row for a record of the practice account, and the cards are the scene's moments", async () => {
  const cards = await stageMoments();
  const views = await momentViews();
  // One card for each of the scene's moments that says something, in the scene's order: no card comes from anywhere else.
  assert.equal(cards.length, views.length);
  cards.forEach((card, index) => {
    const records = views[index]?.rows ?? [];
    assert.equal((card.rows ?? []).length, records.length, `${card.tab}: a row for each record shown, no more`);
    for (const row of card.rows ?? []) {
      assert.ok(records.some((record) => record.connectorId === row.id && record.name === row.text && record.source === row.source), `${card.tab}: "${row.text}" is not a row of a record of the account`);
    }
    assert.deepEqual((card.rows ?? []).map((row) => row.id), records.map((record) => record.connectorId), `${card.tab}: the rows keep the app's order`);
  });
});
