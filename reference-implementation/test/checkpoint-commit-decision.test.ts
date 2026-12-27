// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Unit oracle for decideCheckpointCommits: which staged STATE_STREAM cursors
 * may commit at DONE. Each test pins one rule so a mutation to it reddens on
 * its own. End-to-end coverage through runConnector lives in
 * detail-coverage-shortfall-severity, runtime-stream-collection-failed-commit
 * and stream-evidence.
 *
 * Contract: Collection Profile v0.2.0 Sections 5.6 (coverage accounting),
 * 5.7 (STREAM_EVIDENCE is diagnostic) and 5.8 (checkpoint commit).
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  type CheckpointCommitInput,
  type CoverageReport,
  coveredRequiredKeys,
  decideCheckpointCommits,
  streamsCheckpointedBy,
} from "../runtime/checkpoint-commit-decision.ts";
import { capCoveredCount } from "../runtime/connector-gap-bounding.ts";

function input(overrides: Partial<CheckpointCommitInput>): CheckpointCommitInput {
  return {
    coverageByStateStream: new Map(),
    detailParentsByStream: new Map(),
    durableGaps: [],
    inScopeStreams: new Set(),
    omissions: [],
    stagedStateStreams: [],
    stateStreamByStream: new Map(),
    ...overrides,
  };
}

/** One DETAIL_COVERAGE report, unless overridden. */
function report(overrides: Partial<CoverageReport> & { requiredKeys: string[] }): CoverageReport {
  return {
    hydratedKeys: new Set(),
    rejectedKeys: new Set(),
    stream: "details",
    ...overrides,
  };
}

/**
 * The runtime hands the decision the whole settled entry, which also carries
 * its own runtime-specific arrays (index.ts settleDetailCoverage spreads it).
 */
function withRuntimeArrays(
  coverage: CoverageReport,
  arrays: {
    emptyKeys?: ReadonlySet<string>;
    optionalSkipKeys?: ReadonlySet<string>;
    unchangedKeys?: ReadonlySet<string>;
  }
): CoverageReport {
  return { ...coverage, ...arrays };
}

/** One parent `orders` whose detail stream `details` declares it in parent_streams. */
function detailInput(coverage: CoverageReport, extra: Partial<CheckpointCommitInput> = {}): CheckpointCommitInput {
  return input({
    coverageByStateStream: new Map([["orders", [coverage]]]),
    detailParentsByStream: new Map([["details", new Set(["orders"])]]),
    inScopeStreams: new Set(["orders", "details"]),
    stagedStateStreams: ["orders"],
    ...extra,
  });
}

const SHORTFALL_ONE_KEY = {
  kind: "coverage_shortfall",
  missingKeyCount: 1,
  requiredKeyCount: 1,
  stateStream: "orders",
  stream: "details",
} as const;

test("with nothing reported, every staged state stream commits in staging order", () => {
  const decision = decideCheckpointCommits(input({ stagedStateStreams: ["b", "a", "c"] }));
  assert.deepEqual(decision, { commit: ["b", "a", "c"], withheld: [] });
});

test("an in-scope detail stream with no coverage report withholds its declared parent", () => {
  const decision = decideCheckpointCommits(
    input({
      detailParentsByStream: new Map([["details", new Set(["orders"])]]),
      inScopeStreams: new Set(["orders", "details"]),
      stagedStateStreams: ["orders", "other"],
    })
  );
  assert.deepEqual(decision.commit, ["other"]);
  assert.deepEqual(decision.withheld, [
    {
      kind: "coverage_report_missing",
      stateStream: "orders",
      stream: "details",
    },
  ]);
});

test("an out-of-scope detail stream needs no coverage report", () => {
  const decision = decideCheckpointCommits(
    input({
      detailParentsByStream: new Map([["details", new Set(["orders"])]]),
      inScopeStreams: new Set(["orders"]),
      stagedStateStreams: ["orders"],
    })
  );
  assert.deepEqual(decision.commit, ["orders"]);
});

test("a hydrated declaration credits its required key with no accepted record behind it (Section 5.6)", () => {
  const decision = decideCheckpointCommits(detailInput(report({ hydratedKeys: new Set(["k"]), requiredKeys: ["k"] })));
  assert.deepEqual(decision, { commit: ["orders"], withheld: [] });
});

test("a required key with no hydrated declaration, gap or other accounting withholds", () => {
  const decision = decideCheckpointCommits(detailInput(report({ requiredKeys: ["k"] })));
  assert.deepEqual(decision, { commit: [], withheld: [SHORTFALL_ONE_KEY] });
});

test("runtime-specific empty, unchanged and optional-skip arrays neither credit a key nor release a checkpoint", () => {
  const runtimeArrays = [
    { emptyKeys: new Set(["k"]) },
    { unchangedKeys: new Set(["k"]) },
    { optionalSkipKeys: new Set(["k"]) },
  ];
  for (const arrays of runtimeArrays) {
    const decision = decideCheckpointCommits(detailInput(withRuntimeArrays(report({ requiredKeys: ["k"] }), arrays)));
    assert.deepEqual(decision, { commit: [], withheld: [SHORTFALL_ONE_KEY] }, JSON.stringify(Object.keys(arrays)));
  }
});

test("a rejected record uncredits a hydrated key, but a durable gap for that key still covers it", () => {
  const rejected = decideCheckpointCommits(
    detailInput(
      report({
        hydratedKeys: new Set(["k"]),
        rejectedKeys: new Set(["k"]),
        requiredKeys: ["k"],
      })
    )
  );
  assert.deepEqual(rejected, { commit: [], withheld: [SHORTFALL_ONE_KEY] });

  const gapped = decideCheckpointCommits(
    detailInput(report({ rejectedKeys: new Set(["k"]), requiredKeys: ["k"] }), {
      durableGaps: [
        {
          parent_stream: "orders",
          record_key: "k",
          status: "pending",
          stream: "details",
        },
      ],
    })
  );
  assert.deepEqual(gapped.commit, ["orders"]);
});

test("coveredRequiredKeys counts hydrated keys no rejection contradicts, and nothing else", () => {
  const covered = coveredRequiredKeys(
    withRuntimeArrays(
      report({
        hydratedKeys: new Set(["h", "r"]),
        rejectedKeys: new Set(["r"]),
        requiredKeys: ["h", "r", "e", "u", "s", "g"],
      }),
      {
        emptyKeys: new Set(["e"]),
        optionalSkipKeys: new Set(["s"]),
        unchangedKeys: new Set(["u"]),
      }
    )
  );
  assert.deepEqual(covered, ["h"]);
});

test("a hydrated key and a gapped key together commit; a key with neither withholds with an exact count", () => {
  const decision = decideCheckpointCommits(
    detailInput(report({ hydratedKeys: new Set(["k"]), requiredKeys: ["k", "m"] }), {
      durableGaps: [
        {
          parent_stream: "orders",
          record_key: "m",
          status: "pending",
          stream: "details",
        },
      ],
    })
  );
  assert.deepEqual(decision, { commit: ["orders"], withheld: [] });

  const short = decideCheckpointCommits(
    detailInput(report({ hydratedKeys: new Set(["k"]), requiredKeys: ["k", "m"] }))
  );
  assert.deepEqual(short, {
    commit: [],
    withheld: [{ ...SHORTFALL_ONE_KEY, missingKeyCount: 1, requiredKeyCount: 2 }],
  });
});

test("a pending, recovered or set-aside durable gap credits its key; any other status does not", () => {
  for (const [status, commits, reason] of [
    ["pending", true, "temporary_unavailable"],
    ["recovered", true, "temporary_unavailable"],
    ["terminal", true, "quarantined"],
    ["terminal", false, "gone"],
    ["abandoned", false, "quarantined"],
  ] as const) {
    const decision = decideCheckpointCommits(
      detailInput(report({ requiredKeys: ["k"] }), {
        durableGaps: [
          {
            parent_stream: "orders",
            reason,
            record_key: "k",
            status,
            stream: "details",
          },
        ],
      })
    );
    assert.deepEqual(decision.commit, commits ? ["orders"] : [], `status=${status} reason=${reason}`);
  }
});

test("a durable gap credits only the same stream and a numeric key matches its string form", () => {
  const otherStream = decideCheckpointCommits(
    detailInput(report({ requiredKeys: ["7"] }), {
      durableGaps: [
        {
          parent_stream: "orders",
          record_key: 7,
          status: "pending",
          stream: "other",
        },
      ],
    })
  );
  assert.deepEqual(otherStream.commit, []);
  const sameStream = decideCheckpointCommits(
    detailInput(report({ requiredKeys: ["7"] }), {
      durableGaps: [
        {
          parent_stream: "orders",
          record_key: 7,
          status: "pending",
          stream: "details",
        },
      ],
    })
  );
  assert.deepEqual(sameStream.commit, ["orders"]);
});

test("a parentless durable gap credits a single-parent stream but not a multi-parent one", () => {
  const gap = { record_key: "k", status: "pending", stream: "details" };
  const single = decideCheckpointCommits(detailInput(report({ requiredKeys: ["k"] }), { durableGaps: [gap] }));
  assert.deepEqual(single.commit, ["orders"]);

  const multi = decideCheckpointCommits(
    input({
      coverageByStateStream: new Map([
        ["orders", [report({ requiredKeys: ["k"] })]],
        ["returns", [report({ requiredKeys: [] })]],
      ]),
      detailParentsByStream: new Map([["details", new Set(["orders", "returns"])]]),
      durableGaps: [gap],
      inScopeStreams: new Set(["orders", "returns", "details"]),
      stagedStateStreams: ["orders", "returns"],
    })
  );
  assert.deepEqual(multi.commit, ["returns"]);
});

test("a durable gap under a different parent does not credit this parent", () => {
  const decision = decideCheckpointCommits(
    detailInput(report({ requiredKeys: ["k"] }), {
      durableGaps: [
        {
          parent_stream: "returns",
          record_key: "k",
          status: "pending",
          stream: "details",
        },
      ],
    })
  );
  assert.deepEqual(decision.commit, []);
});

test("a retryable skip withholds only the stream's own state stream", () => {
  const decision = decideCheckpointCommits(
    input({
      omissions: [{ source: "retryable_skip", stream: "b" }],
      stagedStateStreams: ["a", "b"],
    })
  );
  assert.deepEqual(decision.commit, ["a"]);
  assert.deepEqual(decision.withheld, [
    {
      kind: "reported_omission",
      source: "retryable_skip",
      stateStream: "b",
      stream: "b",
    },
  ]);
});

test("STREAM_EVIDENCE is diagnostic: a state_stream child's unaccounted outcomes never withhold its parent (Section 5.7)", () => {
  // The decision takes no STREAM_EVIDENCE input. The runtime's
  // `outcomes.unaccounted > 0` fact for `bodies` (child of `messages`) is
  // therefore absent here, and the parent commits.
  const decision = decideCheckpointCommits(
    input({
      stagedStateStreams: ["messages"],
      stateStreamByStream: new Map([["bodies", "messages"]]),
    })
  );
  assert.deepEqual(decision, { commit: ["messages"], withheld: [] });
});

test("a genuine stream_collection_failed omission on the same child still withholds its parent", () => {
  // Control for the STREAM_EVIDENCE test above: the gating path is intact.
  const decision = decideCheckpointCommits(
    input({
      omissions: [{ source: "stream_collection_failed", stream: "bodies" }],
      stagedStateStreams: ["messages"],
      stateStreamByStream: new Map([["bodies", "messages"]]),
    })
  );
  assert.deepEqual(decision, {
    commit: [],
    withheld: [
      {
        kind: "reported_omission",
        source: "stream_collection_failed",
        stateStream: "messages",
        stream: "bodies",
      },
    ],
  });
});

test("an omission on one child does not withhold an unrelated staged stream", () => {
  // Scope: `bodies` belongs to `messages` only, so `other` still commits.
  const decision = decideCheckpointCommits(
    input({
      omissions: [{ source: "stream_collection_failed", stream: "bodies" }],
      stagedStateStreams: ["messages", "other"],
      stateStreamByStream: new Map([["bodies", "messages"]]),
    })
  );
  assert.deepEqual(decision.commit, ["other"]);
  assert.deepEqual(
    decision.withheld.map((reason) => reason.kind),
    ["reported_omission"]
  );
});

test("an omission on a parent_streams child withholds every declared parent, reported or not", () => {
  const decision = decideCheckpointCommits(
    input({
      coverageByStateStream: new Map([
        ["orders", [report({ requiredKeys: [] })]],
        ["returns", [report({ requiredKeys: [] })]],
      ]),
      detailParentsByStream: new Map([["details", new Set(["orders", "returns"])]]),
      inScopeStreams: new Set(["orders", "returns", "details"]),
      omissions: [{ source: "stream_collection_failed", stream: "details" }],
      stagedStateStreams: ["orders", "returns", "other"],
    })
  );
  assert.deepEqual(decision.commit, ["other"]);
});

test("an omission on an unstaged stream withholds nothing", () => {
  const decision = decideCheckpointCommits(
    input({
      omissions: [{ source: "retryable_skip", stream: "unstaged" }],
      stagedStateStreams: ["a"],
    })
  );
  assert.deepEqual(decision, { commit: ["a"], withheld: [] });
});

test("an omission that names no stream withholds every staged state stream", () => {
  const decision = decideCheckpointCommits(
    input({
      omissions: [{ source: "retryable_skip", stream: null }],
      stagedStateStreams: ["a", "b"],
    })
  );
  assert.deepEqual(decision.commit, []);
  assert.deepEqual(decision.withheld, [
    {
      kind: "reported_omission",
      source: "retryable_skip",
      stateStream: "a",
      stream: null,
    },
    {
      kind: "reported_omission",
      source: "retryable_skip",
      stateStream: "b",
      stream: null,
    },
  ]);
});

test("reasons are grouped by staged state stream: missing reports, then shortfalls, then omissions", () => {
  const decision = decideCheckpointCommits(
    input({
      coverageByStateStream: new Map([["orders", [report({ requiredKeys: ["k"], stream: "lines" })]]]),
      detailParentsByStream: new Map([
        ["details", new Set(["orders"])],
        ["lines", new Set(["orders"])],
      ]),
      inScopeStreams: new Set(["orders", "details", "lines"]),
      omissions: [{ source: "retryable_skip", stream: "orders" }],
      stagedStateStreams: ["orders"],
    })
  );
  assert.deepEqual(
    decision.withheld.map((reason) => reason.kind),
    ["coverage_report_missing", "coverage_shortfall", "reported_omission"]
  );
});

test("capCoveredCount never raises a declared count, caps it at the provable ceiling, and keeps unknown", () => {
  assert.equal(capCoveredCount(null, 5, 1), null);
  assert.equal(capCoveredCount(2, 2, 1), 1);
  assert.equal(capCoveredCount(1, 5, 1), 1);
  assert.equal(capCoveredCount(3, 2, 5), 0);
});

// A declared parent may itself be a state_stream child (the manifest validator
// allows the chain), so its raw name differs from the staged cursor key. The
// runtime passes raw manifest maps, so the decision must map parents itself.
test("a declared parent whose state_stream is aliased withholds the aliased cursor", () => {
  const decision = decideCheckpointCommits(
    input({
      detailParentsByStream: new Map([["items", new Set(["orders"])]]),
      inScopeStreams: new Set(["orders", "items"]),
      omissions: [{ source: "retryable_skip", stream: "items" }],
      stagedStateStreams: ["orders_cursor"],
      stateStreamByStream: new Map([["orders", "orders_cursor"]]),
    })
  );
  assert.deepEqual(decision.commit, []);
  assert.deepEqual(decision.withheld.map((reason) => reason.kind).sort(), [
    "coverage_report_missing",
    "reported_omission",
  ]);
});

const chain = {
  detailParentsByStream: new Map([
    ["items", new Set(["orders"])],
    ["attachments", new Set(["items"])],
  ]),
  inScopeStreams: new Set(["orders", "items", "attachments"]),
};
const hydrated = (stream: string, key: string) => ({
  hydratedKeys: new Set([key]),
  rejectedKeys: new Set<string>(),
  requiredKeys: [key],
  stream,
});

test("a chain of three streams commits when each step is accounted for, a gap under its own parent included", () => {
  const coverageByStateStream = new Map([
    ["orders", [hydrated("items", "i1")]],
    ["items", [{ ...hydrated("attachments", "a1"), hydratedKeys: new Set<string>() }]],
  ]);
  const staged = input({ ...chain, coverageByStateStream, stagedStateStreams: ["orders", "items"] });
  assert.deepEqual(decideCheckpointCommits(staged).commit, [], "a missing attachment holds every place above it");
  const gap = { parent_stream: "items", record_key: "a1", status: "pending", stream: "attachments" };
  assert.deepEqual(decideCheckpointCommits({ ...staged, durableGaps: [gap] }).commit, ["orders", "items"]);
});

test("a set-aside gap at the end of a chain releases every place above it, only under its own parent", () => {
  const coverageByStateStream = new Map([
    ["orders", [hydrated("items", "i1")]],
    ["items", [{ ...hydrated("attachments", "a1"), hydratedKeys: new Set<string>() }]],
  ]);
  const setAside = { parent_stream: "items", reason: "quarantined", record_key: "a1", status: "terminal", stream: "attachments" };
  const committed = (gap: typeof setAside) =>
    decideCheckpointCommits(
      input({ ...chain, coverageByStateStream, durableGaps: [gap], stagedStateStreams: ["orders", "items"] })
    ).commit;
  assert.deepEqual(committed(setAside), ["orders", "items"]);
  assert.deepEqual(committed({ ...setAside, reason: "gone" }), [], "a gap given up for good does not account for the key");
  assert.deepEqual(committed({ ...setAside, parent_stream: "orders" }), [], "a gap under another parent does not either");
});

test("a report is not asked for about a parent outside the run's scope", () => {
  const decision = decideCheckpointCommits(
    input({ ...chain, inScopeStreams: new Set(["orders", "attachments"]), stagedStateStreams: ["orders"] })
  );
  assert.deepEqual(decision.commit, ["orders"]);
});

test("a circle of declared parents ends, and holds every place in it", () => {
  const decision = decideCheckpointCommits(
    input({
      omissions: [{ source: "retryable_skip", stream: "a" }],
      stagedStateStreams: ["a", "b", "other"],
      stateStreamByStream: new Map([["a", "b"], ["b", "a"]]),
    })
  );
  assert.deepEqual(decision.commit, ["other"]);
});

test("control: an unaliased parent still withholds its own cursor on a child omission", () => {
  const decision = decideCheckpointCommits(
    input({
      detailParentsByStream: new Map([["items", new Set(["orders"])]]),
      inScopeStreams: new Set(["orders", "items"]),
      omissions: [{ source: "retryable_skip", stream: "items" }],
      stagedStateStreams: ["orders"],
    })
  );
  assert.deepEqual(decision.commit, []);
  assert.ok(decision.withheld.some((reason) => reason.kind === "reported_omission"));
});

test("control: an aliased parent does not withhold an unrelated staged cursor", () => {
  const decision = decideCheckpointCommits(
    input({
      detailParentsByStream: new Map([["items", new Set(["orders"])]]),
      inScopeStreams: new Set(["orders", "items"]),
      omissions: [{ source: "retryable_skip", stream: "items" }],
      stagedStateStreams: ["orders_cursor", "other"],
      stateStreamByStream: new Map([["orders", "orders_cursor"]]),
    })
  );
  assert.deepEqual(decision.commit, ["other"]);
});

test("a STATE vouches for its own stream and every stream it owns, in manifest order", () => {
  const ownership = {
    detailParentsByStream: new Map([
      ["line_items", new Set(["orders"])],
      ["shared_detail", new Set(["orders", "returns"])],
    ]),
    stateStreamByStream: new Map([["order_notes", "orders"]]),
  };
  const manifestStreams = ["orders", "order_notes", "line_items", "shared_detail", "returns", "items"];
  assert.deepEqual(streamsCheckpointedBy("orders", manifestStreams, ownership), [
    "orders",
    "order_notes",
    "line_items",
    "shared_detail",
  ]);
  assert.deepEqual(streamsCheckpointedBy("returns", manifestStreams, ownership), ["returns", "shared_detail"]);
  assert.deepEqual(streamsCheckpointedBy("items", manifestStreams, ownership), ["items"]);
});

test("an empty declared parent list does not shadow the static state_stream that owns a child omission", () => {
  const decision = decideCheckpointCommits(
    input({
      detailParentsByStream: new Map([["bodies", new Set<string>()]]),
      omissions: [{ source: "stream_collection_failed", stream: "bodies" }],
      stagedStateStreams: ["messages"],
      stateStreamByStream: new Map([["bodies", "messages"]]),
    })
  );
  assert.deepEqual(decision.commit, [], "the messages place must not move past the omitted bodies");
  assert.deepEqual(decision.withheld, [
    {
      kind: "reported_omission",
      source: "stream_collection_failed",
      stateStream: "messages",
      stream: "bodies",
    },
  ]);
});

test("a coverage report under one declared parent does not answer for another parent", () => {
  const decision = decideCheckpointCommits(
    input({
      coverageByStateStream: new Map([["returns", [report({ requiredKeys: [] })]]]),
      detailParentsByStream: new Map([["details", new Set(["orders", "returns"])]]),
      inScopeStreams: new Set(["orders", "returns", "details"]),
      stagedStateStreams: ["orders", "returns"],
    })
  );
  assert.deepEqual(decision.commit, ["returns"], "only the parent that got a report may move its place");
  assert.deepEqual(decision.withheld, [
    {
      kind: "coverage_report_missing",
      stateStream: "orders",
      stream: "details",
    },
  ]);
});

test("a durable gap for record key 0 credits that key, so the place can move", () => {
  const decision = decideCheckpointCommits(
    detailInput(report({ requiredKeys: ["0"] }), {
      durableGaps: [
        {
          parent_stream: "orders",
          record_key: 0,
          status: "pending",
          stream: "details",
        },
      ],
    })
  );
  assert.deepEqual(decision, { commit: ["orders"], withheld: [] }, "key 0 is owed by the gap, not missing");
});
