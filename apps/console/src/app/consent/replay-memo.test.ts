// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Risk: a person presses Allow twice before the page's scripts load, and the second press finds the request already
 * answered, so the app never gets its code.
 * Oracle: the same press, from the same person for the same request with the same ticks, gets the first press's
 * answer, while it is in flight and for a short time after; anything different is decided on its own; a refusal is
 * not remembered.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createReplayMemo, formTicks, pressKey } from "./replay-memo.ts";

const forever = () => true;
const never = () => false;

test("a second press while the first is being answered shares the first's answer", async () => {
  const memo = createReplayMemo<string>({ max: 8, ttlMs: 1000 });
  let runs = 0;
  let finish!: (value: string) => void;
  const first = memo.run("k", () => { runs++; return new Promise<string>(resolve => { finish = resolve; }); }, forever);
  const second = memo.run("k", () => { runs++; return Promise.resolve("again"); }, forever);
  finish("redirect-with-code");
  assert.equal(await first, "redirect-with-code");
  assert.equal(await second, "redirect-with-code");
  assert.equal(runs, 1);
});

test("a second press after the first has been answered gets the same answer, until the answer is old", async () => {
  let clock = 0;
  const memo = createReplayMemo<string>({ max: 8, now: () => clock, ttlMs: 1000 });
  let runs = 0;
  const press = () => memo.run("k", async () => `answer ${++runs}`, forever);
  assert.equal(await press(), "answer 1");
  clock = 999;
  assert.equal(await press(), "answer 1");
  clock = 1000;
  assert.equal(await press(), "answer 2");
});

test("another press is decided on its own", async () => {
  const memo = createReplayMemo<string>({ max: 8, ttlMs: 1000 });
  assert.equal(await memo.run("a", async () => "for a", forever), "for a");
  assert.equal(await memo.run("b", async () => "for b", forever), "for b");
});

test("a refusal is given to those waiting on it and then forgotten, so the person can fix the page and press again", async () => {
  const memo = createReplayMemo<string>({ max: 8, ttlMs: 1000 });
  let finish!: (value: string) => void;
  const first = memo.run("k", () => new Promise<string>(resolve => { finish = resolve; }), never);
  const waiting = memo.run("k", async () => "unused", never);
  finish("refused");
  assert.equal(await first, "refused");
  assert.equal(await waiting, "refused");
  assert.equal(await memo.run("k", async () => "second try", never), "second try");
});

test("a press that throws is not remembered", async () => {
  const memo = createReplayMemo<string>({ max: 8, ttlMs: 1000 });
  await assert.rejects(memo.run("k", async () => { throw new Error("down"); }, forever), /down/);
  assert.equal(await memo.run("k", async () => "recovered", forever), "recovered");
});

test("the memory is bounded: the oldest answer goes first", async () => {
  const memo = createReplayMemo<string>({ max: 2, ttlMs: 1000 });
  let runs = 0;
  for (const key of ["a", "b", "c"]) await memo.run(key, async () => `${key}${++runs}`, forever);
  assert.equal(await memo.run("c", async () => "unused", forever), "c3");
  assert.equal(await memo.run("a", async () => `a${++runs}`, forever), "a4");
});

test("a press is the same only for the same person, the same request and the same ticks", () => {
  const ticks: [string, string][] = [["source", "s1"], ["confirm_reviewed_decision", "1"]];
  const base = pressKey("owner_session=a", "challenge-1", ticks);
  assert.equal(pressKey("owner_session=a", "challenge-1", [...ticks].reverse()), base, "the order the browser sent them in does not matter");
  assert.notEqual(pressKey("owner_session=b", "challenge-1", ticks), base, "another person");
  assert.notEqual(pressKey(null, "challenge-1", ticks), base, "no session");
  assert.notEqual(pressKey("owner_session=a", "challenge-2", ticks), base, "another request");
  assert.notEqual(pressKey("owner_session=a", "challenge-1", [["source", "s2"], ["confirm_reviewed_decision", "1"]]), base, "other ticks");
  assert.notEqual(pressKey("owner_session=a", "challenge-1", [...ticks, ["stream", "x"]]), base, "an extra tick");
  assert.notEqual(pressKey("owner_session=a", "challenge-1", [["source", "s1confirm_reviewed_decision"], ["", "1"]]), base, "ticks cannot be re-cut into others");
});

test("the ticks of a form are what it sent, without the fields Next adds to address the action", () => {
  const form = new FormData();
  form.append("$ACTION_REF_1", "");
  form.append("$ACTION_1:0", "{\"id\":\"x\"}");
  form.append("source", "s1");
  form.append("source", "s2");
  form.append("confirm_reviewed_decision", "1");
  form.append("upload", new File(["x"], "x.txt"));
  assert.deepEqual(formTicks(form), [["source", "s1"], ["source", "s2"], ["confirm_reviewed_decision", "1"]]);
});
