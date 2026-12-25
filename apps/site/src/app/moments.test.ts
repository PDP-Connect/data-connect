// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The six cards of the opening, in order: Friends, Health, Money, Memory, Your year, Work. Money and Memory are drawn from Sam's records (the
// sentence is the scene's, every row is the app's row for a record the moment names). The other four are the hand-written cards of 9 December,
// word for word (life.ts DESIGN_MOMENTS, marked as design props until they move to the scene). The scene keeps all of its records.

import assert from "node:assert/strict";
import test from "node:test";
import { SAM_MOMENTS, type SamMoment } from "../../../../e2e/scenes/scenes/site-person.ts";
import { DESIGN_MOMENTS } from "./life.ts";
import { momentViews, stageMoments, STAGE_ORDER } from "./moments.ts";

const messages = SAM_MOMENTS.filter((moment): moment is SamMoment => "message" in moment);
const sceneMessage = (key: string): string | undefined => messages.find((moment) => moment.key === key)?.message;

test("the six cards are Friends, Health, Money, Memory, Your year, Work, each with its own assistant and ask", async () => {
  const cards = await stageMoments();
  assert.deepEqual(cards.map((card) => [card.tab, card.who, card.ask]), [
    ["Friends", "Sam asked Claude", "What should I know before dinner tonight?"],
    ["Health", "Sam asked ChatGPT", "Why am I so tired lately?"],
    ["Money", "Sam asked ChatGPT", "What was that $412.89 Amazon charge?"],
    ["Memory", "Sam asked Claude", "Which apartment did I pick, and why?"],
    ["Your year", "Sam asked Claude", "What did my year look like?"],
    ["Work", "Sam asked Codex", "Where did I leave off yesterday?"],
  ]);
  assert.deepEqual(cards.map((card) => card.key), STAGE_ORDER);
});

test("Money and Memory say what the scene says; the other four are the hand-written cards, word for word as on 9 December", async () => {
  const cards = await stageMoments();
  const card = (key: string) => cards.find((candidate) => candidate.key === key);
  assert.equal(card("money")?.message, sceneMessage("what-it-was"));
  assert.equal(card("memory")?.message, sceneMessage("switch-assistants"));
  assert.deepEqual(cards.filter((candidate) => DESIGN_MOMENTS.some((moment) => moment.key === candidate.key)), [...DESIGN_MOMENTS]);
  // The words, as they stood on 9 December (commit a2bed49af2).
  assert.equal(card("friends")?.message, "Dinner with Maya at 7. She just signed up for her first marathon, you still owe her $24 for climbing, and you promised to watch Severance.");
  assert.equal(card("health")?.message, "You sleep 52 minutes less on nights you order dinner after 10. That has happened nine times since September.");
  assert.equal(card("year")?.message, "You ran 412 miles, merged 87 pull requests and played Big Thief for 61 hours. Your fastest runs and your busiest weeks of code were the same weeks.");
  assert.equal(card("work")?.message, "In Claude Code you got the importer passing, except dates. The failing test is parse_iso_week, and your open pull request still needs it.");
  assert.deepEqual(card("friends")?.rows?.map((row) => [row.source, row.text, row.when]), [
    ["WhatsApp", "Maya: I DID IT. Portland Marathon, October!!", "Tue"],
    ["Venmo", "Maya Chen requested $24.00: climbing", "Nov 28"],
    ["Netflix", "Severance: not in your viewing history", ""],
  ]);
  assert.deepEqual(card("work")?.rows?.map((row) => [row.source, row.text, row.when]), [
    ["Claude Code", "Fix the importer's date parsing", "Yesterday"],
    ["GitHub", "#42 Importer: handle ISO weeks", "Open"],
  ]);
});

test("Health draws fourteen nights of sleep, the four late ones marked, and Your year has three figures labelled in full and no rows", async () => {
  const cards = await stageMoments();
  const health = cards.find((card) => card.key === "health");
  assert.equal(health?.nights?.length, 14);
  assert.equal(health?.nights?.filter((night) => night.late).length, 4);
  assert.equal(health?.rows, undefined);
  const year = cards.find((card) => card.tab === "Your year")!;
  assert.deepEqual(year.stats?.map((stat) => [stat.figure, stat.unit, stat.source.id]), [
    ["412", "miles run", "strava"], ["87", "pull requests", "github"], ["61", "hours of Big Thief", "spotify"],
  ]);
  assert.equal(year.rows, undefined);
});

test("each scene moment shows the rows it names, or the newest of each service; every row is of a service the moment draws on", async () => {
  const views = await momentViews();
  assert.deepEqual(views.map((view) => [view.key, view.rows.length]), [
    ["friends", 3], ["play", 3], ["what-it-was", 3], ["switch-assistants", 2], ["your-year", 0], ["paid", 3],
  ]);
  for (const view of views) {
    const services = new Set(view.services.map((service) => service.connectorId));
    for (const row of view.rows) assert.ok(services.has(row.connectorId), `${view.key} shows a ${row.connectorId} row`);
  }
  const money = views.find((view) => view.key === "what-it-was")!;
  assert.deepEqual(money.rows.map((row) => row.name), ["Amazon", "Queen mattress, medium firm", "Mattress protector, queen"]);
  for (const row of money.rows) assert.ok(row.name.length <= 30, `${row.name} is cut on a 390-wide phone`);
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
  assert.equal(row("Friends", "Severance: not in your viewing history").when, "");
  assert.equal(plain(row("Friends", "Maya Chen requested $24.00: climbing").when), "Nov 28");
  for (const card of cards) for (const each of card.rows ?? []) assert.doesNotMatch(each.when, /^ ·|· $|^·|·$/, `${card.tab}: "${each.when}"`);
  // The scene's own undated rows (the Play card's, which leaves the opening) keep showing no date in the app's rows.
  const play = (await momentViews()).find((view) => view.key === "play");
  assert.equal(play?.rows.find((candidate) => candidate.name === "Hades II")?.day, "");
});

test("the scene's Work moment (which leaves the opening) still shows both deposits and then the invoice, newest first", async () => {
  const paid = (await momentViews()).find((view) => view.key === "paid");
  assert.deepEqual(paid?.rows.map((row) => row.name), ["Okafor Design", "Brightline Studio", "Invoice 1042, Henderson & Co., $2,400"]);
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

test("every row on the two drawn cards is the app's row for a record of the practice account", async () => {
  const cards = await stageMoments();
  const views = await momentViews();
  for (const [key, viewKey] of [["money", "what-it-was"], ["memory", "switch-assistants"]] as const) {
    const card = cards.find((candidate) => candidate.key === key);
    const records = views.find((view) => view.key === viewKey)?.rows ?? [];
    assert.ok(card, key);
    assert.equal((card.rows ?? []).length, records.length, `${card.tab}: a row for each record shown, no more`);
    for (const row of card.rows ?? []) {
      assert.ok(records.some((record) => record.connectorId === row.id && record.name === row.text && record.source === row.source), `${card.tab}: "${row.text}" is not a row of a record of the account`);
    }
    assert.deepEqual((card.rows ?? []).map((row) => row.id), records.map((record) => record.connectorId), `${card.tab}: the rows keep the app's order`);
  }
});
