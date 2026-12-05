// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The model for setup-attempt.ts: a small host, and every order in which the attempt can end, the answer can
// be lost, and another tab can start a setup first. Each run is checked against the four rules in that file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ownOperation, type ServicesRead, type SetupStarted, startSetup } from "./setup-attempt.ts";

type Hosted = { operationId: string; attemptId?: string } | null;
type Reply = "read" | "lost-after-apply" | "lost-before-apply" | "refused";
type EndAt = "never" | "before-start" | "during-start" | "during-follow-up";
type Looking = "no" | "yes" | "back-during-find";
type Before = "none" | "another-tab";

const replies: Reply[] = ["read", "lost-after-apply", "lost-before-apply", "refused"];
const ends: EndAt[] = ["never", "before-start", "during-start", "during-follow-up"];
const lookings: Looking[] = ["no", "yes", "back-during-find"];
const befores: Before[] = ["none", "another-tab"];

async function run(reply: Reply, endAt: EndAt, looking: Looking, before: Before, followUp: "ok" | "fails") {
  const ours = "attempt-ours";
  // What the host holds when the request arrives: nothing, or a setup another tab started after this page last read it.
  let held: Hosted = before === "none" ? null : { operationId: "op-other", attemptId: "attempt-other-tab" };
  let ended = endAt === "before-start";
  let backOnTheWay = looking === "yes";
  const cancelled: { operationId: string; heldThen: Hosted }[] = [];
  const reach = (point: EndAt) => {
    if (endAt === point) ended = true;
  };
  const apply = (): SetupStarted => {
    if (held) return { created: false, entry: { setup: held } };
    held = { operationId: "op-ours", attemptId: ours };
    return { created: true, entry: { setup: held } };
  };
  const outcome = await startSetup<string>({
    attemptId: ours,
    providerId: "svc",
    start: async () => {
      await Promise.resolve();
      if (reply === "refused") throw new Error("refused");
      if (reply === "lost-before-apply") {
        reach("during-start");
        throw new Error("no answer");
      }
      const answer = apply();
      reach("during-start");
      if (reply === "lost-after-apply") throw new Error("no answer");
      return answer;
    },
    readFresh: async () => {
      await Promise.resolve();
      reach("during-follow-up");
      if (followUp === "fails") throw new Error("aborted");
      return "state";
    },
    readServices: async (): Promise<ServicesRead> => {
      await Promise.resolve();
      if (looking === "back-during-find") backOnTheWay = true;
      return { services: [{ providerId: "svc", setup: held }] };
    },
    isCurrent: () => !ended,
    looking: () => backOnTheWay,
    cancel: async (operationId) => {
      cancelled.push({ operationId, heldThen: held });
      if (held?.operationId === operationId) held = null;
    },
  }).then(
    (result) => (!result.stopped && result.failed ? { failure: result.failure, abandon: result.abandon } : { result, abandon: result.stopped ? null : result.abandon }),
    (failure: unknown) => ({ failure, abandon: null })
  );
  return { outcome, cancelled, get held(): Hosted { return held; }, endNow: () => { ended = true; }, get ended() { return ended; }, backOnTheWay, createdByUs: before === "none" && endAt !== "before-start" && (reply === "read" || reply === "lost-after-apply") };
}

test("a setup is cancelled only when the host says this attempt created it, in every order of events", async () => {
  let runs = 0;
  for (const reply of replies)
    for (const endAt of ends)
      for (const looking of lookings)
        for (const before of befores)
          for (const followUp of ["ok", "fails"] as const) {
            runs += 1;
            const label = JSON.stringify({ reply, endAt, looking, before, followUp });
            const seen = await run(reply, endAt, looking, before, followUp);
            // Rule 1: nothing but this attempt's own setup is ever cancelled, and another tab's setup stays.
            for (const call of seen.cancelled) {
              assert.equal(call.heldThen?.attemptId, "attempt-ours", `cancelled a setup that is not this attempt's: ${label}`);
            }
            if (before === "another-tab") assert.equal(seen.held?.operationId, "op-other", `another tab's setup was lost: ${label}`);
            // Rule 4: while the attempt is wanted, or someone looks at the way, nothing is cancelled.
            if (!seen.ended) assert.deepEqual(seen.cancelled, [], `cancelled a wanted attempt: ${label}`);
            if (looking === "yes") assert.deepEqual(seen.cancelled, [], `cancelled while someone looks at the way: ${label}`);
            // Rules 2 and 3: an attempt that ended (in whichever wait it was in) after it created a setup settles that setup, whichever wait it ended in.
            if (seen.createdByUs && seen.ended && looking === "no") {
              assert.equal(seen.held, null, `a setup created by an ended attempt was left behind: ${label}`);
              assert.deepEqual(seen.cancelled.map((call) => call.operationId), ["op-ours"], label);
            }
            // The person came back while the setup was being found: it stays for Try again.
            if (seen.createdByUs && seen.ended && looking === "back-during-find" && reply === "lost-after-apply") {
              assert.equal(seen.held?.operationId, "op-ours", `a setup was cancelled after the person came back: ${label}`);
            }
            // An attempt that ended asked nothing more and says it stopped; a wanted one finishes or surfaces what went wrong.
            const result = "result" in seen.outcome ? seen.outcome.result : undefined;
            if (seen.ended) assert.ok(result?.stopped === true, `an ended attempt must report it stopped: ${label}`);
            else if (reply === "read") assert.ok(result?.stopped === false, `a wanted attempt did not finish: ${label}`);
            else assert.ok("failure" in seen.outcome, `a lost or refused request must surface: ${label}`);
            if (endAt === "before-start") assert.equal(seen.held?.attemptId === "attempt-ours", false, `an ended attempt still asked the host: ${label}`);
          }
  assert.ok(runs >= 100, `ran ${runs} orders`);
});

// The attempt ends after startSetup returned but before its result reached the person: the way changed, or the card went away.
test("an attempt that ends after the setup was started settles it, and only its own", async () => {
  for (const reply of ["read", "lost-after-apply"] as const)
    for (const looking of lookings)
      for (const before of befores) {
        const label = JSON.stringify({ reply, looking, before });
        const seen = await run(reply, "never", looking, before, "ok");
        assert.ok(seen.outcome.abandon, `a request that was sent can be settled later: ${label}`);
        seen.endNow();
        await seen.outcome.abandon();
        for (const call of seen.cancelled) assert.equal(call.heldThen?.attemptId, "attempt-ours", label);
        if (before === "another-tab") assert.equal(seen.held?.operationId, "op-other", label);
        if (before === "none" && looking === "no") assert.equal(seen.held, null, `a setup the ended attempt created was left behind: ${label}`);
        if (looking === "yes") assert.deepEqual(seen.cancelled, [], label);
        if (before === "none" && looking === "back-during-find" && reply === "lost-after-apply") assert.equal(seen.held?.operationId, "op-ours", label);
      }
});

test("a setup with another attempt's id, or none, is never this attempt's", () => {
  assert.equal(ownOperation("a", { operationId: "op", attemptId: "a" }), "op");
  assert.equal(ownOperation("a", { operationId: "op", attemptId: "b" }), null);
  assert.equal(ownOperation("a", { operationId: "op" }), null);
  assert.equal(ownOperation("a", null), null);
});

test("a confirmed setup is still settled when the follow-up read is what the attempt was waiting on", async () => {
  const seen = await run("read", "during-follow-up", "no", "none", "fails");
  assert.deepEqual(seen.cancelled.map((call) => call.operationId), ["op-ours"]);
  assert.equal(seen.held, null);
});

test("a setup that another tab started is not cancelled when the reply was lost", async () => {
  const seen = await run("lost-before-apply", "during-start", "no", "another-tab", "ok");
  assert.deepEqual(seen.cancelled, []);
  assert.equal(seen.held?.operationId, "op-other");
});
