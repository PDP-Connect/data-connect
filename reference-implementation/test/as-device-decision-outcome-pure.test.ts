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

import { createDeviceApprovalAttempts } from "../server/device-approval-attempts.ts";
import {
  type AsDeviceDecisionDependencies,
  type AsDeviceDecisionInput,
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
    attempts: createDeviceApprovalAttempts({ max: 5 }),
    // biome-ignore lint/suspicious/noEmptyBlockStatements: intentional no-op test double represents an optional side effect.
    expire: async () => {},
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
  assert.equal(out.userCode, "UC-1");
  assert.deepEqual(calls.approve, [["UC-1", "owner"]], "approve called");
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

test("executeAsDeviceDecision: five wrong codes close the request, and the right code then approves nothing", async () => {
  let status = "pending";
  const approved: string[] = [];
  const expired: string[] = [];
  const deps = baseDeps({
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async (uc) => {
      approved.push(uc);
    },
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    expire: async (id) => {
      expired.push(id);
      status = "expired";
    },
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    getByApprovalId: async () => ({ status, user_code: "WDJB-MJHT" }),
  });
  const guess = (userCode: string) => executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-1", userCode }), deps);
  const outcomes = [];
  for (const wrong of ["AAAA-0001", "AAAA-0002", "AAAA-0003", "AAAA-0004", "AAAA-0005"]) outcomes.push(await guess(wrong));
  assert.deepEqual(outcomes.map((o) => (o.outcome === "failure" ? [o.status, o.errorCode] : "ok")), [
    [400, "user_code_mismatch"],
    [400, "user_code_mismatch"],
    [400, "user_code_mismatch"],
    [400, "user_code_mismatch"],
    [429, "too_many_attempts"],
  ]);
  assert.deepEqual(expired, ["ap-1"], "the request is closed once, by the fifth wrong code");
  const after = await guess("WDJB-MJHT");
  assert.ok(after.outcome === "failure");
  assert.equal(after.status, 404);
  assert.deepEqual(approved, [], "the right code approves nothing once the request is closed");
});

test("executeAsDeviceDecision: a right code before the limit approves and clears the count", async () => {
  const approved: string[] = [];
  const deps = baseDeps({
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async (uc) => {
      approved.push(uc);
    },
    getByApprovalId: async () => ({ status: "pending", user_code: "WDJB-MJHT" }),
  });
  const run = (userCode: string) => executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-1", userCode }), deps);
  for (let i = 0; i < 4; i += 1) await run(`BAD${i}`);
  assert.ok((await run("WDJB-MJHT")).outcome === "success");
  for (let i = 0; i < 4; i += 1) assert.equal(((await run(`BAD${i}`)) as { status: number }).status, 400, "the count started again");
  assert.deepEqual(approved, ["WDJB-MJHT"]);
});

test("executeAsDeviceDecision: a code that is not a plausible code is refused without a store call, and counts", async () => {
  let approveCalls = 0;
  const deps = baseDeps({
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async () => {
      approveCalls += 1;
    },
    getByApprovalId: async () => ({ status: "pending", user_code: "WDJB-MJHT" }),
  });
  for (const bad of ["x".repeat(5000), "WDJB MJHT; DROP", "ÅÄÖ", "A".repeat(17)]) {
    const out = await executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-1", userCode: bad }), deps);
    assert.ok(out.outcome === "failure");
    assert.equal(out.errorCode, "invalid_user_code", bad.slice(0, 20));
    assert.equal(out.status, 400);
  }
  assert.equal(approveCalls, 0);
  // Four counted already; the fifth, even a plausible one, closes the request.
  const fifth = await executeAsDeviceDecision(inputFor({ action: "approve", approvalId: "ap-1", userCode: "ZZZZ-ZZZZ" }), deps);
  assert.ok(fifth.outcome === "failure");
  assert.equal(fifth.errorCode, "too_many_attempts");
});

test("executeAsDeviceDecision: wrong codes with no approval_id block that owner for a while, then clear", async () => {
  let now = 0;
  const approved: string[] = [];
  const deps = baseDeps({
    attempts: createDeviceApprovalAttempts({ blockMs: 60_000, max: 3, now: () => now }),
    // biome-ignore lint/suspicious/useAwait: async test doubles retain the Promise-returning dependency contract and its microtask timing.
    approve: async (uc) => {
      if (uc !== "RIGHT1") {
        throw Object.assign(new Error("Unknown user code"), { code: "not_found" });
      }
      approved.push(uc);
    },
  });
  const run = (userCode: string, subjectId = "owner") => executeAsDeviceDecision(inputFor({ action: "approve", subjectId, userCode }), deps);
  assert.deepEqual([(await run("W1")), (await run("W2")), (await run("W3"))].map((o) => (o.outcome === "failure" ? o.errorCode : "ok")), [
    "not_found",
    "not_found",
    "too_many_attempts",
  ]);
  const blocked = await run("RIGHT1");
  assert.ok(blocked.outcome === "failure");
  assert.equal(blocked.status, 429);
  assert.deepEqual(approved, [], "a blocked owner approves nothing, even with the right code");
  assert.ok((await run("RIGHT1", "someone-else")).outcome === "success", "another owner is not blocked");
  now += 60_000;
  assert.ok((await run("RIGHT1")).outcome === "success", "the block ends by itself");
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
