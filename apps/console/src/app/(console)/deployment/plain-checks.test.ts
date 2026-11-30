// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildServerPractice,
  plainServerChecks,
  checksHeadline,
} from "./plain-checks.ts"
for (const state of [
  "fine",
  "search-off",
  "attention",
  "blocked",
  "checking",
]) {
  test(`server practice ${state} has five checks and an honest verdict`, () => {
    const model = buildServerPractice(state)!
    const rows = plainServerChecks(model.inputs, model.address, model.probe)
    assert.equal(rows.length, 5)
    assert.doesNotMatch(
      rows.map(row => row.sentence).join(" "),
      /PDPP|readiness|origin|connector|deployment/
    )
    assert.match(
      checksHeadline(rows),
      state === "blocked"
        ? /can’t work/
        : state === "attention"
          ? /needs attention/
          : state === "checking"
            ? /Checking/
            : /Everything is working/
    )
  })
}

test("address repair matches desktop and server capabilities", () => {
  const model = buildServerPractice("fine")!;
  const desktop = plainServerChecks(model.inputs, "https://another.example", model.probe, true)[1]!;
  const server = plainServerChecks(model.inputs, "https://another.example", model.probe, false)[1]!;
  assert.equal(desktop.href, "/settings/remote-access");
  assert.equal(server.href, undefined);
  assert.match(server.action!, /where DataConnect is installed/);
});

test("the missing-password repair opens the sign-in page", () => {
  const model = buildServerPractice("blocked")!;
  const password = plainServerChecks(model.inputs, null, model.probe, true)[0]!;
  assert.equal(password.href, "/settings/sign-in");
});

test("a search check that could not run is not reported as working", () => {
  const model = buildServerPractice("fine")!;
  const inputs = { ...model.inputs, embeddingBackendAvailable: false, embeddingWarmStatus: null };
  const rows = plainServerChecks(inputs, model.address, model.probe);
  const search = rows.find(row => row.name === "Search")!;
  assert.match(search.sentence, /could not check/);
  assert.equal(search.status, "warn");
  assert.equal(checksHeadline(rows), "1 check needs attention.");
});

test("the headline is a status line, so no heading is left with only another heading under it", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./server-checks.tsx", import.meta.url), "utf8");
  // GRAMMAR.md 1: a Check page's one-sentence verdict, drawn under the head.
  assert.match(source, /<p className="rr-g-verdict" role="status">\{checksHeadline\(rows\)\}<\/p>/);
});

test("the headline does not say everything works while configured search is still getting ready", () => {
  const model = buildServerPractice("fine")!
  const getting = {
    ...model.inputs,
    embeddingBackendAvailable: false,
    embeddingModelCachePresent: false,
    embeddingWarmStatus: { ...(model.inputs.embeddingWarmStatus ?? {}), status: "downloading", mode: "semantic" },
  } as typeof model.inputs
  const rows = plainServerChecks(getting, model.address, model.probe)
  assert.equal(rows.find(row => row.name === "Search")!.status, "info")
  assert.doesNotMatch(checksHeadline(rows), /Everything is working/)
  assert.match(checksHeadline(rows), /Search/)
  const off = buildServerPractice("search-off")!
  assert.match(checksHeadline(plainServerChecks(off.inputs, off.address, off.probe)), /Everything is working/)
})

// Round 8 (F9): a check marked as needing attention offers the step; it never leaves the person guessing.
test("every check that needs attention names a step", () => {
  for (const state of ["fine", "search-off", "attention", "blocked", "checking"]) {
    const model = buildServerPractice(state)!;
    const searchUnknown = { ...model.inputs, embeddingBackendAvailable: false, embeddingWarmStatus: null };
    for (const inputs of [model.inputs, searchUnknown]) {
      for (const row of plainServerChecks(inputs, model.address, model.probe, true)) {
        if (row.status === "warn" || row.status === "error") assert.ok(row.action || row.href, `${state}: ${row.name}`);
      }
    }
  }
});

for (const state of [null, "building"] as const) {
  test(`storage with index state ${state} cannot claim everything is working`, () => {
    const model = buildServerPractice("fine")!;
    const rows = plainServerChecks({ ...model.inputs, vectorIndexState: state }, model.address, model.probe);
    const storage = rows.find(row => row.name === "Storage")!;
    assert.equal(storage.status, "warn");
    assert.doesNotMatch(storage.sentence, /stored and indexed/);
    assert.doesNotMatch(checksHeadline(rows), /Everything is working/);
    assert.ok(storage.action || storage.href);
  });
}

for (const fieldCount of [0, 2]) {
  test(`a built report with ${fieldCount} semantic fields makes no indexing claim`, async () => {
    const { extractReadinessInputs } = await import("../components/deployment-readiness-rows.ts");
    const model = buildServerPractice("fine")!;
    const report = {
      database: { path: "", top_relations: [] }, disk_headroom: [],
      environment: [{ name: "PDPP_OWNER_PASSWORD", provenance: "redacted" }, { name: "PDPP_REFERENCE_ORIGIN", provenance: "present", value: model.address }],
      semantic: {
        backend: { configured: true, available: true, model_cache_present: true, download_allowed: true },
        index: { kind: "sqlite-vec", state: "built", backfill_progress: null },
        participation: {
          connector_count: fieldCount ? 1 : 0, stream_count: fieldCount ? 1 : 0, field_count: fieldCount,
          tuples: ["title", "body"].slice(0, fieldCount).map(field => ({ connector_id: "archive", stream: "notes", field, provenance: "native" })),
        },
      },
    } as unknown as import("../lib/ref-client.ts").DeploymentDiagnostics;
    const rows = plainServerChecks(extractReadinessInputs(report), model.address, model.probe);
    const storage = rows.find(row => row.name === "Storage")!;
    assert.equal(storage.status, "ok");
    assert.match(storage.sentence, /No search-index problems were reported/);
    assert.doesNotMatch(storage.sentence, /stored and indexed/);
  });
}
