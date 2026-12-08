// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// The model for setup-attempt.ts: a small host, and every order in which the attempt can end, the answer can
// be lost, a request can reach the host late, and another tab can start a setup first. Each run is checked
// against the rules in that file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmAbandon, ownOperation, type PendingAbandon, type SetupStarted, startSetup } from "./setup-attempt.ts";

type Hosted = { operationId: string; attemptId?: string } | null;
// "late-*": the console gets no answer and the host has not applied the request yet. It applies it later: just
// before it hears the abandon, or after (the request was waiting on the provider lane or metadata).
type Reply = "read" | "lost-after-apply" | "lost-before-apply" | "refused" | "late-before-abandon" | "late-after-abandon";
type EndAt = "never" | "before-start" | "during-start" | "during-follow-up";
type Looking = "no" | "yes";
type Before = "none" | "another-tab";
// What happens to the console's abandon request: it reaches the host and is acknowledged; it is lost on the way
// once, then goes through; it reaches the host but the acknowledgement is lost once; or it never gets through.
type Ack = "acked" | "lost-once" | "reply-lost-once" | "lost-always";

const replies: Reply[] = ["read", "lost-after-apply", "lost-before-apply", "refused", "late-before-abandon", "late-after-abandon"];
const ends: EndAt[] = ["never", "before-start", "during-start", "during-follow-up"];
const lookings: Looking[] = ["no", "yes"];
const befores: Before[] = ["none", "another-tab"];
const acks: Ack[] = ["acked", "lost-once", "reply-lost-once", "lost-always"];

async function run(reply: Reply, endAt: EndAt, looking: Looking, before: Before, followUp: "ok" | "fails", tombstones = true, ack: Ack = "acked") {
  const ours = "attempt-ours";
  // What the host holds when the request arrives: nothing, or a setup another tab started after this page last read it.
  let held: Hosted = before === "none" ? null : { operationId: "op-other", attemptId: "attempt-other-tab" };
  let ended = endAt === "before-start";
  const abandoned = new Set<string>();
  const cancelled: { operationId: string; heldThen: Hosted }[] = [];
  let pending = false;
  const pendingAbandons: PendingAbandon[] = [];
  const store = {
    list: () => [...pendingAbandons],
    add: (entry: PendingAbandon) => void pendingAbandons.push(entry),
    remove: (attemptId: string) => void pendingAbandons.splice(0, pendingAbandons.length, ...pendingAbandons.filter((item) => item.attemptId !== attemptId)),
  };
  let unresolved = 0;
  let abandonSends = 0;
  // The host hears the abandon: a request still waiting is applied first if it was ahead, then the attempt is recorded.
  const hostAbandon = () => {
    if (pending && reply === "late-before-abandon") {
      pending = false;
      apply();
    }
    abandoned.add(ours);
    if (held?.attemptId === ours) {
      cancelled.push({ operationId: held.operationId, heldThen: held });
      held = null;
    }
  };
  const reach = (point: EndAt) => {
    if (endAt === point) ended = true;
  };
  // The host reserves a setup for the request, unless the console abandoned that attempt first.
  const apply = (): SetupStarted | null => {
    if (tombstones && abandoned.has(ours)) return null;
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
      if (reply === "late-before-abandon" || reply === "late-after-abandon") {
        pending = true;
        reach("during-start");
        throw new Error("no answer");
      }
      const answer = apply();
      reach("during-start");
      if (reply === "lost-after-apply") throw new Error("no answer");
      return answer ?? { created: false };
    },
    readFresh: async () => {
      await Promise.resolve();
      reach("during-follow-up");
      if (followUp === "fails") throw new Error("aborted");
      return "state";
    },
    abandon: {
      send: async () => {
        await Promise.resolve();
        abandonSends += 1;
        if (ack === "lost-always" || (ack === "lost-once" && abandonSends === 1)) throw new Error("the abandon did not get through");
        hostAbandon();
        if (ack === "reply-lost-once" && abandonSends === 1) throw new Error("the acknowledgement was lost");
      },
      pending: store,
      wait: async () => {},
      unresolved: () => {
        unresolved += 1;
      },
    },
    isCurrent: () => !ended,
    looking: () => looking === "yes",
  }).then(
    (result) => (!result.stopped && result.failed ? { failure: result.failure, abandon: result.abandon } : { result, abandon: result.stopped ? null : result.abandon }),
    (failure: unknown) => ({ failure, abandon: null })
  );
  return {
    outcome,
    cancelled,
    get pendingAbandons() {
      return [...pendingAbandons];
    },
    get unresolved() {
      return unresolved;
    },
    // The page loads again (or the person presses Try again): every abandon still pending is sent, and this time it gets through.
    async reload() {
      for (const entry of [...pendingAbandons]) await confirmAbandon({ send: async () => hostAbandon(), pending: store, wait: async () => {} }, entry);
    },
    // A request that was still on its way reaches the host after everything the console did.
    arrive() {
      if (pending) {
        pending = false;
        apply();
      }
    },
    get held(): Hosted {
      return held;
    },
    endNow: () => {
      ended = true;
    },
    get ended() {
      return ended;
    },
    // The host would have created this attempt's setup if nothing stopped it.
    createdByUs: before === "none" && endAt !== "before-start" && reply !== "refused",
  };
}

// What breaks the rules in one run; empty when none does. `settledLater` is for a run whose attempt ended after startSetup returned.
function problems(seen: Awaited<ReturnType<typeof run>>, label: string, looking: Looking, before: Before): string[] {
  const found: string[] = [];
  // Rule 1: nothing but this attempt's own setup is ever cancelled, and another tab's setup stays.
  for (const call of seen.cancelled) if (call.heldThen?.attemptId !== "attempt-ours") found.push(`cancelled a setup that is not this attempt's: ${label}`);
  if (before === "another-tab" && seen.held?.operationId !== "op-other") found.push(`another tab's setup was lost: ${label}`);
  // Rule 4: while the attempt is wanted, or someone looks at the way, nothing is cancelled.
  if (!seen.ended && seen.cancelled.length > 0) found.push(`cancelled a wanted attempt: ${label}`);
  if (looking === "yes" && seen.cancelled.length > 0) found.push(`cancelled while someone looks at the way: ${label}`);
  // Rules 2, 3 and 5: an attempt that ended, whichever wait it ended in and whenever its request reached the host, leaves no setup of its own behind.
  if (seen.ended && looking === "no" && seen.held?.attemptId === "attempt-ours") found.push(`a setup created by an ended attempt was left behind: ${label}`);
  return found;
}

// An abandon the host acknowledged is forgotten; one it did not is kept and shown. Either way, once the page loads
// again (or the person presses Try again) the host hears it, whichever order that and the late request come in.
function abandonProblems(seen: Awaited<ReturnType<typeof run>>, ack: Ack, label: string): string[] {
  const found: string[] = [];
  if (ack !== "lost-always" && seen.pendingAbandons.length > 0) found.push(`an acknowledged abandon was left pending: ${label}`);
  if (ack !== "lost-always" && seen.unresolved > 0) found.push(`an acknowledged abandon was shown as unresolved: ${label}`);
  if (ack === "lost-always" && seen.pendingAbandons.length > 0 && seen.unresolved === 0) found.push(`an abandon that never got through was not shown: ${label}`);
  return found;
}
async function afterwards(seen: Awaited<ReturnType<typeof run>>, order: "late-request-first" | "reload-first") {
  if (order === "late-request-first") {
    seen.arrive();
    await seen.reload();
  } else {
    await seen.reload();
    seen.arrive();
  }
}
const orders = ["late-request-first", "reload-first"] as const;

test("a setup is cancelled only when the host says this attempt created it, in every order of events", async () => {
  let runs = 0;
  for (const reply of replies)
    for (const endAt of ends)
      for (const looking of lookings)
        for (const before of befores)
          for (const followUp of ["ok", "fails"] as const)
          for (const ack of acks)
          for (const order of orders) {
            runs += 1;
            const label = JSON.stringify({ reply, endAt, looking, before, followUp, ack, order });
            const seen = await run(reply, endAt, looking, before, followUp, true, ack);
            assert.deepEqual(abandonProblems(seen, ack, label), []);
            await afterwards(seen, order);
            assert.deepEqual(problems(seen, label, looking, before), []);
            // An attempt that ended asked nothing more and says it stopped; a wanted one finishes or surfaces what went wrong.
            const result = "result" in seen.outcome ? seen.outcome.result : undefined;
            if (seen.ended) assert.ok(result?.stopped === true, `an ended attempt must report it stopped: ${label}`);
            else if (reply === "read") assert.ok(result?.stopped === false, `a wanted attempt did not finish: ${label}`);
            else assert.ok("failure" in seen.outcome, `a lost or refused request must surface: ${label}`);
            if (endAt === "before-start") assert.equal(seen.held?.attemptId === "attempt-ours", false, `an ended attempt still asked the host: ${label}`);
          }
  assert.ok(runs >= 1000, `ran ${runs} orders`);
});

// The attempt ends after startSetup returned but before its result reached the person: the way changed, or the card went away.
test("an attempt that ends after the setup was started settles it, and only its own", async () => {
  for (const reply of ["read", "lost-after-apply", "late-before-abandon", "late-after-abandon"] as const)
    for (const looking of lookings)
      for (const before of befores)
      for (const ack of acks)
      for (const order of orders) {
        const label = JSON.stringify({ reply, looking, before, ack, order });
        const seen = await run(reply, "never", looking, before, "ok", true, ack);
        // A request that failed while wanted is surfaced; its abandon is what settles it later.
        assert.ok(seen.outcome.abandon, `a request that was sent can be settled later: ${label}`);
        seen.endNow();
        await seen.outcome.abandon();
        assert.deepEqual(abandonProblems(seen, ack, label), []);
        await afterwards(seen, order);
        assert.deepEqual(problems(seen, label, looking, before), []);
      }
});

// The request had not been reserved when the console gave up and asked the host about it: the host held nothing
// for this attempt yet, so an empty answer proved nothing. Without the host's record of the abandoned attempt, the
// request then reserves a setup nobody settles.
test("a request that reaches the host after the attempt was abandoned reserves nothing, and fails without the host's record", async () => {
  const withRecord = await run("late-after-abandon", "during-start", "no", "none", "ok");
  withRecord.arrive();
  assert.equal(withRecord.held, null);
  const without = await run("late-after-abandon", "during-start", "no", "none", "ok", false);
  without.arrive();
  assert.equal(without.held?.attemptId, "attempt-ours");
  assert.ok(problems(without, "without the record", "no", "none").length > 0);
});

// The abandon never reaches the host: nothing is said to have been cancelled, the attempt stays pending where a
// reload finds it, and the page shows it. The setup the late request creates is cancelled when the host finally hears.
test("an abandon that cannot be sent stays pending and is shown, and the host hears it when it is sent again", async () => {
  const seen = await run("late-after-abandon", "during-start", "no", "none", "ok", true, "lost-always");
  assert.deepEqual(seen.pendingAbandons, [{ providerId: "svc", attemptId: "attempt-ours" }]);
  assert.equal(seen.unresolved, 1);
  seen.arrive();
  assert.equal(seen.held?.attemptId, "attempt-ours", "until the host hears the abandon the late request can still create a setup");
  await seen.reload();
  assert.equal(seen.held, null, "the host cancels it as soon as it hears");
  assert.deepEqual(seen.pendingAbandons, []);
});

test("an abandon is tried again with a wait between tries, and gives up after the last", async () => {
  const waits: number[] = [];
  let sends = 0;
  const kept: PendingAbandon[] = [{ providerId: "svc", attemptId: "a" }];
  const deps = {
    send: async () => {
      sends += 1;
      if (sends < 3) throw new Error("lost");
    },
    pending: { list: () => kept, add: () => undefined, remove: () => void kept.splice(0) },
    wait: async (ms: number) => void waits.push(ms),
  };
  assert.equal(await confirmAbandon(deps, kept[0]!), true);
  assert.deepEqual(waits, [300, 1200]);
  assert.equal(kept.length, 0);
  const never = { ...deps, send: async () => { throw new Error("lost"); }, wait: async (ms: number) => void waits.push(ms) };
  waits.length = 0;
  kept.push({ providerId: "svc", attemptId: "b" });
  assert.equal(await confirmAbandon({ ...never, pending: { ...deps.pending, remove: () => assert.fail("nothing was acknowledged") } }, kept[0]!), false);
  assert.deepEqual(waits, [300, 1200, 4000]);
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

// The host answered and the setup is this attempt's, but the cancel does not get through: it is kept pending and
// shown, exactly like an abandon for a reply that was never read, and the host cancels it when it hears.
test("a known setup whose cancel cannot be sent stays pending and is shown, and is cancelled when the host hears", async () => {
  const seen = await run("read", "during-follow-up", "no", "none", "fails", true, "lost-always");
  assert.equal(seen.held?.attemptId, "attempt-ours");
  assert.deepEqual(seen.pendingAbandons, [{ providerId: "svc", attemptId: "attempt-ours" }]);
  assert.equal(seen.unresolved, 1);
  await seen.reload();
  assert.equal(seen.held, null);
  assert.deepEqual(seen.cancelled.map((call) => call.operationId), ["op-ours"]);
  assert.deepEqual(seen.pendingAbandons, []);
});

test("a setup that another tab started is not cancelled when the reply was lost", async () => {
  const seen = await run("lost-before-apply", "during-start", "no", "another-tab", "ok");
  assert.deepEqual(seen.cancelled, []);
  assert.equal(seen.held?.operationId, "op-other");
});
