// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Pure, no-DB unit tests for the device-authorization decision (approve/deny)
// operation in operations/as-device-decision/index.ts. No test imports it by name.
// It resolves a device authorization from user_code OR approval_id, then approves
// or denies it — the RFC 8628 verification-UI decision contract.
//
// RED note: auth-surface. Tests OBSERVE the branch/dispatch mapping with stubbed
// store capabilities; no token is minted.
//
// Mutation surface:
//   - neither user_code nor approval_id -> 400/invalid_request.
//   - approval_id with a non-pending / missing row -> 404/not_found.
//   - approve by approval_id needs the matching user_code (missing / wrong -> 400, nothing approved).
//   - approve dispatches deps.approve, deny dispatches deps.deny; success carries userCode.
//   - a thrown store error -> 400 with err.code (default invalid_request) + defaults.

import assert from "node:assert/strict";
import test from "node:test";

import { createFakeCodeGuessBudget } from "./helpers/fake-code-guess-budget.ts";
import {
  type AsDeviceDecisionDependencies,
  type AsDeviceDecisionInput,
  executeAsDeviceCodeLookup,
  executeAsDeviceDecision,
} from "../operations/as-device-decision/index.ts";

class DeviceDecisionError extends Error {
  code?: string;
  request_id?: string;
  trace_id?: string;
}

function inputFor(
  overrides: Partial<AsDeviceDecisionInput> & { action: AsDeviceDecisionInput["action"] }
): AsDeviceDecisionInput {
  return {
    approvalId: null,
    budgetKey: "owner",
    subjectId: "owner",
    userCode: null,
    ...overrides,
  };
}

function baseDeps(overrides: Partial<AsDeviceDecisionDependencies> = {}): AsDeviceDecisionDependencies {
  return {
    // biome-ignore lint/suspicious/noEmptyBlockStatements: intentional no-op test double represents an optional side effect.
    approve: async () => {},
    // biome-ignore lint/suspicious/noEmptyBlockStatements: intentional no-op test double represents an optional side effect.
    deny: async () => {},
    codeGuessBudget: createFakeCodeGuessBudget({ max: 5 }),
    recordWrongCode: async () => ({ closed: false }),
    getByApprovalId: async () => ({ status: "pending", user_code: "UC-FROM-ROW" }),
    ...overrides,
  };
}

test("executeAsDeviceDecision: neither user_code nor approval_id is a 400 invalid_request", async () => {
  const out = await executeAsDeviceDecision(inputFor({ action: "approve" }), baseDeps());
  assert.ok(out.outcome === "failure");
  assert.equal(out.status, 400);
  assert.equal(out.errorCode, "invalid_request");
});

test("executeAsDeviceDecision: an approval_id with a non-pending row is a 404 not_found", async () => {
  const out = await executeAsDeviceDecision(
    inputFor({ action: "approve", approvalId: "ap-1" }),
    baseDeps({ getByApprovalId: async () => ({ status: "denied", user_code: "UC" }) })
  );
  assert.ok(out.outcome === "failure");
  assert.equal(out.status, 404);
  assert.equal(out.errorCode, "not_found");
});

test("executeAsDeviceDecision: approve dispatches deps.approve with the resolved user code", async () => {
  const calls: { approve: [string, string][]; deny: string[] } = { approve: [], deny: [] };
  const out = await executeAsDeviceDecision(
    inputFor({ action: "approve", subjectId: "owner", userCode: "UC-1" }),
    baseDeps({
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      approve: async (uc, sid) => {
        calls.approve.push([uc, sid]);
      },
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      deny: async (uc) => {
        calls.deny.push(uc);
      },
    })
  );
  assert.ok(out.outcome === "success");
  assert.equal(out.userCode, "UC1");
  assert.deepEqual(calls.approve, [["UC1", "owner"]], "approve called");
  assert.deepEqual(calls.deny, [], "deny NOT called for an approve action");
});

test("executeAsDeviceDecision: deny dispatches deps.deny (not approve)", async () => {
  const calls = { approve: 0, deny: 0 };
  const out = await executeAsDeviceDecision(
    inputFor({ action: "deny", subjectId: "owner", userCode: "UC-2" }),
    baseDeps({
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      approve: async () => {
        calls.approve += 1;
      },
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      deny: async () => {
        calls.deny += 1;
      },
    })
  );
  assert.ok(out.outcome === "success");
  assert.equal(calls.deny, 1, "deny called");
  assert.equal(calls.approve, 0, "approve NOT called for a deny action");
});

// Risk: approving by approval_id alone let a POST (a stale page, a script) allow whichever request held that id,
// without the person ever matching the code their device shows. The standard device flow has the owner enter
// the request's user code; the approval is accepted only when it matches this exact pending request.
test("executeAsDeviceDecision: approving by approval_id needs the request's user code", async () => {
  const approved: string[] = [];
  const deps = baseDeps({
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async (uc) => {
      approved.push(uc);
    },
    getByApprovalId: async () => ({ status: "pending", user_code: "WDJB-MJHT" }),
  });
  const missing = await executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-2" }), deps);
  assert.ok(missing.outcome === "failure");
  assert.equal(missing.status, 400);
  assert.equal(missing.errorCode, "user_code_required");
  const wrong = await executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-2", userCode: "ZZZZ-ZZZZ" }), deps);
  assert.ok(wrong.outcome === "failure");
  assert.equal(wrong.status, 400);
  assert.equal(wrong.errorCode, "user_code_mismatch");
  assert.deepEqual(approved, [], "nothing was approved without the matching code");
  // The owner may type it without the hyphen or in lower case.
  const typed = await executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-2", userCode: " wdjbmjht " }), deps);
  assert.ok(typed.outcome === "success");
  assert.deepEqual(approved, ["WDJB-MJHT"], "approve is called with the row's own code");
});

test("executeAsDeviceDecision: a user code for another request does not approve this approval_id", async () => {
  const approved: string[] = [];
  const out = await executeAsDeviceDecision(
    inputFor({ action: "approve", approvalId: "ap-mine", userCode: "OTHER-CODE" }),
    baseDeps({
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      approve: async (uc) => {
        approved.push(uc);
      },
      getByApprovalId: async () => ({ status: "pending", user_code: "MINE-CODE" }),
    })
  );
  assert.ok(out.outcome === "failure");
  assert.equal(out.errorCode, "user_code_mismatch");
  assert.deepEqual(approved, []);
});

test("executeAsDeviceDecision: denying by approval_id needs no code", async () => {
  const denied: string[] = [];
  const out = await executeAsDeviceDecision(
    inputFor({ action: "deny", approvalId: "ap-3" }),
    baseDeps({
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      deny: async (uc) => {
        denied.push(uc);
      },
      getByApprovalId: async () => ({ status: "pending", user_code: "UC-ROW" }),
    })
  );
  assert.ok(out.outcome === "success");
  assert.deepEqual(denied, ["UC-ROW"]);
});

test("executeAsDeviceDecision: a thrown store error is a 400 with the error code + carried ids", async () => {
  const out = await executeAsDeviceDecision(
    inputFor({ action: "approve", userCode: "UC-3" }),
    baseDeps({
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      approve: async () => {
        const e = new DeviceDecisionError("bad");
        e.code = "invalid_grant";
        e.request_id = "rq";
        e.trace_id = "tr";
        throw e;
      },
    })
  );
  assert.ok(out.outcome === "failure");
  assert.equal(out.status, 400);
  assert.equal(out.errorCode, "invalid_grant");
  assert.equal(out.requestId, "rq");
  assert.equal(out.traceId, "tr");
});

test("executeAsDeviceDecision: approval_conflict maps to HTTP 409 and preserves trace ids", async () => {
  const out = await executeAsDeviceDecision(
    inputFor({ action: "deny", userCode: "UC-CONFLICT" }),
    baseDeps({
      // biome-ignore lint/suspicious/useAwait: async test double retains the Promise-returning dependency contract.
      deny: async () => {
        const e = new DeviceDecisionError("Pending consent approval conflict");
        e.code = "approval_conflict";
        e.request_id = "rq-conflict";
        e.trace_id = "tr-conflict";
        throw e;
      },
    })
  );
  assert.deepEqual(out, {
    errorCode: "approval_conflict",
    errorMessage: "Pending consent approval conflict",
    outcome: "failure",
    requestId: "rq-conflict",
    status: 409,
    traceId: "tr-conflict",
  });
});

test("executeAsDeviceDecision: a thrown error with no code/message uses the defaults", async () => {
  const out = await executeAsDeviceDecision(
    inputFor({ action: "deny", userCode: "UC-4" }),
    baseDeps({
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      deny: async () => {
        // biome-ignore lint/suspicious/useErrorMessage: the test deliberately verifies the empty-message fallback path.
        throw new Error("");
      },
    })
  );
  assert.ok(out.outcome === "failure");
  assert.equal(out.errorCode, "invalid_request");
  assert.equal(out.errorMessage, "Device decision rejected");
});

// ─── Attempt limits ───────────────────────────────────────────────────────────────────────────
// Risk: a user code is six hex digits and nothing limited guesses at it, so an owner session (or a script
// holding one) could walk the space. Oracle: the outcome of each guess, and whether the request is closed.
// The per-request count lives on the request's row (the store's recordWrongCode); the test double below
// behaves like that store: it counts only while the request is pending and closes it on the fifth.

function requestRow(limit = 5) {
  const row = { status: "pending", user_code: "WDJB-MJHT", wrong: 0 };
  return {
    row,
    recordWrongCode: async () => {
      await Promise.resolve();
      if (row.status !== "pending") return null;
      row.wrong += 1;
      if (row.wrong >= limit) row.status = "expired";
      return { closed: row.status !== "pending" };
    },
  };
}

const outcomeOf = (o: Awaited<ReturnType<typeof executeAsDeviceDecision>>) =>
  o.outcome === "failure" ? [o.status, o.errorCode] : "ok";

test("executeAsDeviceDecision: five wrong codes close the request, and the right code then approves nothing", async () => {
  const approved: string[] = [];
  const { row, recordWrongCode } = requestRow();
  const deps = baseDeps({
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async (uc) => {
      approved.push(uc);
    },
    getByApprovalId: async () => ({ status: row.status, user_code: row.user_code }),
    recordWrongCode,
  });
  const guess = (userCode: string) => executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-1", userCode }), deps);
  const outcomes = [];
  for (const wrong of ["AAAA-0001", "AAAA-0002", "AAAA-0003", "AAAA-0004", "AAAA-0005"]) outcomes.push(await guess(wrong));
  assert.deepEqual(outcomes.map(outcomeOf), [
    [400, "user_code_mismatch"],
    [400, "user_code_mismatch"],
    [400, "user_code_mismatch"],
    [400, "user_code_mismatch"],
    [429, "too_many_attempts"],
  ]);
  assert.equal(row.status, "expired", "the fifth wrong code closed the request");
  assert.deepEqual(outcomeOf(await guess("WDJB-MJHT")), [404, "not_found"]);
  assert.deepEqual(approved, [], "the right code approves nothing once the request is closed");
});

test("executeAsDeviceDecision: a request already closed is refused before any code is compared or counted", async () => {
  let counted = 0;
  let approved = 0;
  const deps = baseDeps({
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async () => {
      approved += 1;
    },
    getByApprovalId: async () => ({ status: "expired", user_code: "WDJB-MJHT" }),
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    recordWrongCode: async () => {
      counted += 1;
      return { closed: false };
    },
  });
  for (const userCode of ["WDJB-MJHT", "NOPE-NOPE"]) {
    const out = await executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-1", userCode }), deps);
    assert.deepEqual(outcomeOf(out), [404, "not_found"]);
  }
  assert.deepEqual([counted, approved], [0, 0]);
});

test("executeAsDeviceDecision: a wrong code on a request that closed after it was read is a 404, not a count", async () => {
  const deps = baseDeps({
    getByApprovalId: async () => ({ status: "pending", user_code: "WDJB-MJHT" }),
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    recordWrongCode: async () => null,
  });
  const out = await executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-1", userCode: "ZZZZ-ZZZZ" }), deps);
  assert.deepEqual(outcomeOf(out), [404, "not_found"]);
});

test("executeAsDeviceDecision: a right code never counts against the request", async () => {
  let counted = 0;
  const approved: string[] = [];
  const deps = baseDeps({
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async (uc) => {
      approved.push(uc);
    },
    getByApprovalId: async () => ({ status: "pending", user_code: "WDJB-MJHT" }),
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    recordWrongCode: async () => {
      counted += 1;
      return { closed: false };
    },
  });
  const out = await executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-1", userCode: "WDJB-MJHT" }), deps);
  assert.ok(out.outcome === "success");
  assert.deepEqual([counted, approved], [0, ["WDJB-MJHT"]]);
});

test("executeAsDeviceDecision: a code that is not a plausible code is refused without a store call, and counts", async () => {
  let approveCalls = 0;
  const { row, recordWrongCode } = requestRow();
  const deps = baseDeps({
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async () => {
      approveCalls += 1;
    },
    getByApprovalId: async () => ({ status: row.status, user_code: row.user_code }),
    recordWrongCode,
  });
  for (const bad of ["x".repeat(5000), "WDJB MJHT; DROP", "ÅÄÖ", "A".repeat(17)]) {
    const out = await executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-1", userCode: bad }), deps);
    assert.deepEqual(outcomeOf(out), [400, "invalid_user_code"], bad.slice(0, 20));
  }
  assert.equal(approveCalls, 0);
  assert.equal(row.wrong, 4, "each one was counted");
  const fifth = await executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-1", userCode: "ZZZZ-ZZZZ" }), deps);
  assert.deepEqual(outcomeOf(fifth), [429, "too_many_attempts"]);
});

// The code-only path cannot name a request (a wrong code matches none), so its budget is per approving owner.
// It is reserved in one atomic store step before the code is looked up, and refunded on a right code, so
// callers racing each other cannot spend more than the budget (the store's atomicity is proved on both
// databases in owner-device-code-guess-budget.test.ts).

test("executeAsDeviceDecision: concurrent code-only guesses cannot exceed the owner's budget", async () => {
  let approveCalls = 0;
  const deps = baseDeps({
    codeGuessBudget: createFakeCodeGuessBudget({ max: 3 }),
    approve: async () => {
      approveCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw Object.assign(new Error("Unknown user code"), { code: "not_found" });
    },
  });
  const outcomes = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      executeAsDeviceDecision(inputFor({ action: "approve", userCode: `GUESS${i}` }), deps)
    )
  );
  assert.equal(approveCalls, 3, "only the budgeted guesses reached the store");
  assert.deepEqual(
    outcomes.map(outcomeOf).filter((o) => o[1] === "too_many_attempts").length,
    7
  );
});

test("executeAsDeviceDecision: wrong code-only guesses block that owner until the window ends; a right one is refunded", async () => {
  let now = 0;
  const approved: string[] = [];
  const deps = baseDeps({
    codeGuessBudget: createFakeCodeGuessBudget({ max: 3, now: () => now, windowMs: 60_000 }),
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async (uc) => {
      if (uc !== "RIGHT1") {
        throw Object.assign(new Error("Unknown user code"), { code: "not_found" });
      }
      approved.push(uc);
    },
  });
  const run = (userCode: string, subjectId = "owner") =>
    executeAsDeviceDecision(inputFor({ action: "approve", budgetKey: subjectId, subjectId, userCode }), deps);
  // Right codes are refunded, so any number of them are admitted.
  for (let i = 0; i < 6; i += 1) assert.ok((await run("RIGHT1")).outcome === "success");
  assert.deepEqual([await run("W1"), await run("W2"), await run("W3")].map(outcomeOf), [
    [400, "not_found"],
    [400, "not_found"],
    [400, "not_found"],
  ]);
  const blocked = await run("RIGHT1");
  assert.deepEqual(outcomeOf(blocked), [429, "too_many_attempts"]);
  assert.equal(approved.length, 6, "a blocked owner approves nothing, even with the right code");
  assert.ok((await run("RIGHT1", "someone-else")).outcome === "success", "another owner is not blocked");
  now += 60_000;
  assert.ok((await run("RIGHT1")).outcome === "success", "the block ends by itself");
});

test("executeAsDeviceDecision: an implausible code-only guess is refused without a store call and keeps its reservation", async () => {
  let approveCalls = 0;
  const deps = baseDeps({
    codeGuessBudget: createFakeCodeGuessBudget({ max: 2 }),
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async () => {
      approveCalls += 1;
    },
  });
  const run = (userCode: string) => executeAsDeviceDecision(inputFor({ action: "approve", userCode }), deps);
  assert.deepEqual(outcomeOf(await run("x".repeat(500))), [400, "invalid_user_code"]);
  assert.deepEqual(outcomeOf(await run("bad code!")), [400, "invalid_user_code"]);
  assert.deepEqual(outcomeOf(await run("GOOD1")), [429, "too_many_attempts"]);
  assert.equal(approveCalls, 0);
});

test("executeAsDeviceDecision: approve is asked for the matched request, not for any request with that code", async () => {
  const seen: unknown[][] = [];
  const out = await executeAsDeviceDecision(
    inputFor({ action: "approve", approvalId: "ap-9", userCode: "wdjb mjht" }),
    baseDeps({
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      approve: async (...args: unknown[]) => {
        seen.push(args);
      },
      getByApprovalId: async () => ({ status: "pending", user_code: "WDJB-MJHT" }),
    })
  );
  assert.ok(out.outcome === "success");
  assert.deepEqual(seen, [["WDJB-MJHT", "owner", undefined, "ap-9"]]);
});

test("executeAsDeviceDecision: the code-only budget is reserved for the approving owner, and a failed refund does not undo the approval", async () => {
  const reserved: string[] = [];
  let refundCalls = 0;
  const approved: string[] = [];
  const deps = baseDeps({
    codeGuessBudget: {
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      reserve: async (ownerSubjectId: string) => {
        reserved.push(ownerSubjectId);
        return {
          admitted: true,
          // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
          refund: async () => {
            refundCalls += 1;
            throw new Error("database went away");
          },
        };
      },
    },
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async (uc) => {
      approved.push(uc);
    },
  });
  const out = await executeAsDeviceDecision(inputFor({ action: "approve", budgetKey: "owner-7", subjectId: "owner-7", userCode: "RIGHT1" }), deps);
  assert.ok(out.outcome === "success", "the approval stands");
  assert.deepEqual(reserved, ["owner-7"]);
  assert.equal(refundCalls, 1);
  assert.deepEqual(approved, ["RIGHT1"]);
});

test("executeAsDeviceDecision: a wrong code-only guess keeps its reservation (no refund)", async () => {
  let refundCalls = 0;
  const deps = baseDeps({
    codeGuessBudget: {
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      reserve: async () => ({
        admitted: true,
        // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
        refund: async () => {
          refundCalls += 1;
        },
      }),
    },
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async () => {
      throw Object.assign(new Error("Unknown user code"), { code: "not_found" });
    },
  });
  const out = await executeAsDeviceDecision(inputFor({ action: "approve", userCode: "WRONG1" }), deps);
  assert.deepEqual(outcomeOf(out), [400, "not_found"]);
  assert.equal(refundCalls, 0);
});

// ─── Every entry that can check a code shares the owner's budget ────────────────────────────────────────────
// Risk: a deny by code only looked the code up with no admission and answered differently for a matching and a
// non-matching code, so it could test codes without limit. The console's own bootstrap flow and the hosted
// /device page deny by user code, so deny by code stays, behind the same per-owner admission as approve.

test("executeAsDeviceDecision: a deny by code only takes a place in the owner's budget", async () => {
  const reserved: string[] = [];
  const denied: string[] = [];
  const deps = baseDeps({
    codeGuessBudget: createFakeCodeGuessBudget({ max: 5 }),
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    deny: async (uc) => {
      denied.push(uc);
    },
  });
  const spy = deps.codeGuessBudget.reserve;
  deps.codeGuessBudget.reserve = async (owner: string) => {
    reserved.push(owner);
    return await spy(owner);
  };
  const out = await executeAsDeviceDecision(inputFor({ action: "deny", budgetKey: "owner-9", subjectId: "owner-9", userCode: "RIGHT1" }), deps);
  assert.ok(out.outcome === "success");
  assert.deepEqual([reserved, denied], [["owner-9"], ["RIGHT1"]]);
});

test("executeAsDeviceDecision: deny by code cannot be used to test codes without limit", async () => {
  const denied: string[] = [];
  const deps = baseDeps({
    codeGuessBudget: createFakeCodeGuessBudget({ max: 3 }),
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    deny: async (uc) => {
      if (uc !== "RIGHT1") {
        throw Object.assign(new Error("Unknown user code"), { code: "not_found" });
      }
      denied.push(uc);
    },
  });
  const run = (userCode: string) => executeAsDeviceDecision(inputFor({ action: "deny", userCode }), deps);
  assert.deepEqual([await run("W1"), await run("W2"), await run("W3")].map(outcomeOf), [
    [400, "not_found"],
    [400, "not_found"],
    [400, "not_found"],
  ]);
  assert.deepEqual(outcomeOf(await run("RIGHT1")), [429, "too_many_attempts"], "refused even for the right code");
  assert.deepEqual(denied, [], "and nothing was denied");
});

test("executeAsDeviceDecision: approve and deny by code spend one budget, and a right code is refunded", async () => {
  const deps = baseDeps({
    codeGuessBudget: createFakeCodeGuessBudget({ max: 3 }),
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async (uc) => {
      if (uc !== "RIGHT1") throw Object.assign(new Error("Unknown user code"), { code: "not_found" });
    },
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    deny: async (uc) => {
      if (uc !== "RIGHT1") throw Object.assign(new Error("Unknown user code"), { code: "not_found" });
    },
  });
  const act = (action: "approve" | "deny", userCode: string) => executeAsDeviceDecision(inputFor({ action, userCode }), deps);
  for (let i = 0; i < 5; i += 1) assert.ok((await act(i % 2 ? "approve" : "deny", "RIGHT1")).outcome === "success");
  await act("approve", "W1");
  await act("deny", "W2");
  await act("approve", "W3");
  assert.deepEqual(outcomeOf(await act("deny", "RIGHT1")), [429, "too_many_attempts"]);
  assert.deepEqual(outcomeOf(await act("approve", "RIGHT1")), [429, "too_many_attempts"]);
});

test("executeAsDeviceDecision: a deny by code with a code that is not plausible is refused without a store call", async () => {
  let denyCalls = 0;
  const deps = baseDeps({
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    deny: async () => {
      denyCalls += 1;
    },
  });
  const out = await executeAsDeviceDecision(inputFor({ action: "deny", userCode: "x".repeat(500) }), deps);
  assert.deepEqual(outcomeOf(out), [400, "invalid_user_code"]);
  assert.equal(denyCalls, 0);
});

test("executeAsDeviceDecision: a deny by approval_id names its request, so it takes nothing from the code budget", async () => {
  let reserveCalls = 0;
  const deps = baseDeps({
    codeGuessBudget: {
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      reserve: async () => {
        reserveCalls += 1;
        return { admitted: false, refund: async () => undefined };
      },
    },
  });
  const out = await executeAsDeviceDecision(inputFor({ action: "deny", approvalId: "ap-3" }), deps);
  assert.ok(out.outcome === "success");
  assert.equal(reserveCalls, 0);
});

test("executeAsDeviceCodeLookup: looking a code up (the hosted page's first step) shares the budget", async () => {
  const pending = { client_id: "c", expires_at: "x", user_code: "RIGHT1" };
  const budget = createFakeCodeGuessBudget({ max: 3 });
  const deps = {
    codeGuessBudget: budget,
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    getByUserCode: async (uc: string) => (uc === "RIGHT1" ? pending : null),
  };
  const look = (userCode: string) => executeAsDeviceCodeLookup({ subjectId: "owner", userCode }, deps);
  for (let i = 0; i < 6; i += 1) assert.deepEqual(await look("RIGHT1"), { outcome: "found", row: pending }, "a match is refunded");
  assert.deepEqual(await look(""), { outcome: "not_found" }, "an empty code takes nothing");
  assert.deepEqual(await look("W1"), { outcome: "not_found" });
  assert.deepEqual(await look("x".repeat(500)), { outcome: "not_found" });
  assert.deepEqual(await look("W2"), { outcome: "not_found" });
  assert.deepEqual(await look("RIGHT1"), { outcome: "too_many_attempts" }, "then refused, even for a right code");
  // The same budget: an approve by code is refused too.
  const approve = await executeAsDeviceDecision(inputFor({ action: "approve", userCode: "RIGHT1" }), baseDeps({ codeGuessBudget: budget }));
  assert.deepEqual(outcomeOf(approve), [429, "too_many_attempts"]);
});

test("a refusal carries how long until the owner may try again, from the budget", async () => {
  const deps = baseDeps({
    codeGuessBudget: {
      // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
      reserve: async () => ({ admitted: false, refund: async () => undefined, retryAfterSeconds: 425 }),
    },
  });
  const approve = await executeAsDeviceDecision(inputFor({ action: "approve", userCode: "RIGHT1" }), deps);
  const deny = await executeAsDeviceDecision(inputFor({ action: "deny", userCode: "RIGHT1" }), deps);
  for (const out of [approve, deny]) {
    assert.ok(out.outcome === "failure");
    assert.equal(out.status, 429);
    assert.equal((out as { retryAfterSeconds?: number }).retryAfterSeconds, 425);
  }
  const look = await executeAsDeviceCodeLookup(
    { subjectId: "owner", userCode: "RIGHT1" },
    { codeGuessBudget: deps.codeGuessBudget, getByUserCode: async () => ({ user_code: "RIGHT1" }) }
  );
  assert.deepEqual(look, { outcome: "too_many_attempts", retryAfterSeconds: 425 });
});

// Risk: a person types the code as it reads on the device (lower case, a space or a hyphen in the middle). The
// operation compared those forms as equal for an approval_id, but the code-only paths passed the raw text to the
// store, so a right code failed the lookup and used a place in the owner's budget. Oracle: the code the store
// is asked for, and the places the budget still has afterwards.
test("a right code typed in lower case, with spaces or a hyphen, is the same code and uses no place", async () => {
  const budget = createFakeCodeGuessBudget({ max: 1 });
  const stored = { client_id: "c", expires_at: "x", user_code: "ABCD1234" };
  const asked: string[] = [];
  const approved: string[] = [];
  const denied: string[] = [];
  const deps = baseDeps({
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async (uc) => {
      approved.push(uc);
    },
    codeGuessBudget: budget,
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    deny: async (uc) => {
      denied.push(uc);
    },
  });
  const lookupDeps = {
    codeGuessBudget: budget,
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    getByUserCode: async (uc: string) => {
      asked.push(uc);
      return uc === stored.user_code ? stored : null;
    },
  };
  for (const typed of ["abcd1234", "abcd-1234", " ab cd 12 34 ", "AbCd-1234"]) {
    assert.deepEqual(await executeAsDeviceCodeLookup({ subjectId: "owner", userCode: typed }, lookupDeps), {
      outcome: "found",
      row: stored,
    });
    assert.equal((await executeAsDeviceDecision(inputFor({ action: "approve", userCode: typed }), deps)).outcome, "success");
    assert.equal((await executeAsDeviceDecision(inputFor({ action: "deny", userCode: typed }), deps)).outcome, "success");
  }
  assert.deepEqual([...new Set(asked)], ["ABCD1234"], "the store is asked for the normalized code");
  assert.deepEqual([...new Set([...approved, ...denied])], ["ABCD1234"], "so is every decision");
  // Nothing was spent: the single place is still there, and only a second one is refused.
  assert.equal((await budget.reserve("owner")).admitted, true);
  assert.equal((await budget.reserve("owner")).admitted, false);
});

// Risk: with owner sign-in off the decision's subject is a name the caller types. Keying the code-guess budget to it
// gave each new name a new budget, so codes could be tried without end. The budget has its own key; the grant
// still goes to the subject. Oracle: which key the budget was asked for, and which subject was approved.
test("the code-guess budget is keyed to the budget key, and the decision still goes to its own subject", async () => {
  const reserved: string[] = [];
  const approved: [string, string][] = [];
  const budget = createFakeCodeGuessBudget({ max: 5 });
  const deps = baseDeps({
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async (uc, subject) => {
      approved.push([uc, subject]);
    },
    codeGuessBudget: {
      reserve: async (key: string) => {
        reserved.push(key);
        return await budget.reserve(key);
      },
    },
  });
  const out = await executeAsDeviceDecision(
    inputFor({ action: "approve", budgetKey: "install", subjectId: "named_person", userCode: "RIGHT1" }),
    deps
  );
  assert.ok(out.outcome === "success");
  assert.deepEqual(reserved, ["install"]);
  assert.deepEqual(approved, [["RIGHT1", "named_person"]]);
  // Changing the subject does not change the budget: six wrong guesses under six names are still one budget of five.
  const wrongDeps = baseDeps({
    approve: async () => {
      throw Object.assign(new Error("no such code"), { code: "invalid_grant" });
    },
    codeGuessBudget: createFakeCodeGuessBudget({ max: 5 }),
  });
  const statuses: number[] = [];
  for (let i = 1; i <= 6; i += 1) {
    const result = await executeAsDeviceDecision(inputFor({ action: "approve", budgetKey: "install", subjectId: `name_${i}`, userCode: `WRONG${i}` }), wrongDeps);
    assert.ok(result.outcome === "failure");
    statuses.push(result.status);
  }
  assert.deepEqual(statuses, [400, 400, 400, 400, 400, 429]);
});
