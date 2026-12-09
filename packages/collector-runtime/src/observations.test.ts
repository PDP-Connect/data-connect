// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCollectorObservation } from "./collector-observation.ts";
import { readLatestCollectorObservation } from "./observation-store.ts";
import type { ObservationLimits } from "./observations.ts";
import { createObservationRun, isObservationIdSyntax, validateDiagnosticDescriptors } from "./observations.ts";

const descriptors = validateDiagnosticDescriptors({
  expectations: [{ id: "field", step: "prepare" }],
  rules: [{ id: "denied", kind: "auth", step: "prepare" }],
  steps: [{ id: "prepare" }],
});

function expectation(id: string, step = "prepare") {
  return {
    attrs: { expectation: "field", final: "absent", states_seen: ["absent"] },
    fact: "element_expectation",
    id,
    step,
    type: "OBSERVATION",
  };
}

function waited(id: string) {
  return { attrs: { awaited: "field", budget_ms: 10 }, fact: "wait_expired", id, step: "prepare", type: "OBSERVATION" };
}

function fixture(declared = true, limits?: ObservationLimits) {
  let now = 0;
  return {
    run: createObservationRun({ declared, descriptors, now: () => now, ...(limits ? { limits } : {}) }),
    setNow(value: number) {
      now = value;
    },
  };
}

test("the generated schema source is the exact frozen Collection Profile blob", () => {
  const schema = readFileSync(new URL("./observation-schema.generated.json", import.meta.url));
  assert.equal(
    createHash("sha256").update(schema).digest("hex"),
    "f4700d582a2cc4fe2b7332cb127dbd0c414338449e2ecc3426d10f3cf07b4ab0"
  );
});

test("portable schema normalizes missing descriptors and rejects invalid declarations without text", () => {
  assert.deepEqual(validateDiagnosticDescriptors(undefined), { expectations: [], rules: [], steps: [] });
  assert.deepEqual(validateDiagnosticDescriptors({ steps: [{ id: "prepare" }] }), {
    expectations: [],
    rules: [],
    steps: [{ id: "prepare" }],
  });
  assert.throws(() => validateDiagnosticDescriptors({ steps: [{ id: "prepare", note: "fixture-only" }] }), {
    code: "descriptor_schema",
  });
  assert.throws(() => validateDiagnosticDescriptors({ steps: [{ id: "prepare" }, { id: "prepare" }] }), {
    code: "descriptor_duplicate_id",
  });
  assert.throws(() => validateDiagnosticDescriptors({ expectations: [{ id: "field", step: "unknown" }] }), {
    code: "descriptor_undeclared_step",
  });
  assert.equal(isObservationIdSyntax("o1"), true);
  assert.equal(isObservationIdSyntax("two words"), false);
});

test("portable intake keeps only typed facts with connector provenance and never echoes rejects", () => {
  const { run } = fixture();
  assert.deepEqual(run.accept(expectation("o1")), { id: "o1", retired: [], status: "accepted" });
  assert.deepEqual(run.accept({ ...waited("o2"), note: "fixture-only" }), { reason: "invalid", status: "rejected" });
  assert.deepEqual(run.accept({ fact: "connector_defect", id: "o3", type: "OBSERVATION" }), {
    reason: "runtime_fact_type",
    status: "rejected",
  });
  assert.deepEqual(run.accept(waited("o2")), { reason: "duplicate_id", status: "rejected" });
  assert.equal(run.hasEmittedId("o2"), true);
  assert.equal(run.hasEmittedId("o3"), true);
  assert.deepEqual(
    run.snapshot().facts.map(({ id }) => id),
    ["o1"]
  );
  assert.equal(JSON.stringify(run.snapshot()).includes("fixture-only"), false);
  assert.deepEqual(fixture(false).run.accept(waited("o1")), { reason: "undeclared_capability", status: "rejected" });
});

test("retired and undeclared facts stay visible but cannot become the owner's diagnosis", () => {
  const { run } = fixture();
  run.accept(expectation("old"));
  assert.equal(run.diagnose(["old"]).category, "expectation_mismatch");
  assert.deepEqual(run.accept({ ...waited("new"), resolves: ["old"] }), {
    id: "new",
    retired: ["old"],
    status: "accepted",
  });
  run.accept(expectation("outside", "unlisted"));
  assert.deepEqual(
    run.snapshot().facts.map(({ id, retired }) => [id, retired]),
    [
      ["old", true],
      ["new", false],
      ["outside", false],
    ]
  );
  assert.deepEqual(run.diagnose(["old", "new", "outside"]), {
    attribution: "none",
    basis: [],
    category: "unknown",
    contributing: [],
  });
});

test("the portable intake applies the count, raw-byte, and rate bounds using an inert clock", () => {
  const exact = JSON.stringify(waited("raw"));
  const { run } = fixture(true, { maxFacts: 64, maxPerWindow: 1000 });
  assert.equal(run.acceptLine(exact.padEnd(2048, " ")).status, "accepted");
  assert.deepEqual(run.acceptLine(JSON.stringify(waited("over")).padEnd(2049, " ")), {
    reason: "oversize",
    status: "rejected",
  });
  for (let i = 1; i < 64; i += 1) {
    assert.equal(run.accept(waited(`fact${i}`)).status, "accepted");
  }
  assert.deepEqual(run.accept(waited("over-count")), { reason: "count_exceeded", status: "rejected" });
  assert.equal(run.snapshot().facts.length, 64);
  assert.equal(run.snapshot().truncated, true);
  assert.deepEqual(run.gateRecoveryHint("not_retriable", "skip_result"), { reason: "truncated", result: "blocked" });
  const limited = fixture(true, { maxPerWindow: 1, windowMs: 10 });
  assert.equal(limited.run.accept(waited("first")).status, "accepted");
  assert.deepEqual(limited.run.accept(waited("same-tick")), { reason: "count_exceeded", status: "rejected" });
  limited.setNow(10);
  assert.equal(limited.run.accept(waited("next-tick")).status, "accepted");
});

test("connector attribution cannot authorize a credential action", () => {
  const { run } = fixture();
  assert.equal(
    run.accept({
      attrs: { kind: "auth_failure", rule: "denied" },
      fact: "provider_message",
      id: "o1",
      type: "OBSERVATION",
    }).status,
    "accepted"
  );
  assert.deepEqual(run.diagnose(["o1"]), {
    attribution: "connector",
    basis: ["o1"],
    category: "auth_rejected",
    contributing: [],
  });
  assert.deepEqual(run.gateRecoveryHint("refresh_credentials", "done_error"), { result: "unsupported" });
  assert.deepEqual(run.gateRecoveryHint("not_retriable", "done_error"), { result: "authorized" });
  assert.deepEqual(run.snapshot().connector_suggestions, [
    { action: "refresh_credentials", attribution: "connector", origin: "done_error" },
  ]);
});

test("terminal OBSERVATION basis and recovery hints stay in owner diagnostics", {
  skip: process.getuid === undefined,
}, () => {
  const directory = mkdtempSync(join(tmpdir(), "obs-basis-"));
  const identity = {
    baseUrl: "http://127.0.0.1:9999",
    connectorId: "fixture",
    deviceId: "device",
    queuePath: join(directory, "queue.sqlite"),
    sourceInstanceId: "source",
  };
  const run = createCollectorObservation({ ...identity, declared: true, descriptorInput: descriptors });
  try {
    assert.equal(run.readLine(JSON.stringify(expectation("o1")), 1), null);
    const done = run.readLine(
      JSON.stringify({
        error: { basis: ["o1"], message: "private-connector-note", recovery_hint: "refresh_credentials" },
        status: "failed",
        type: "DONE",
      }),
      2
    );
    assert.deepEqual(done, { error: { recovery_hint: "unknown" }, status: "failed", type: "DONE" });
    run.persist("failed-run", false);
    const diagnostic = readLatestCollectorObservation(identity);
    assert.deepEqual(diagnostic?.doneBasis, ["o1"]);
    assert.equal(diagnostic?.diagnosis.category, "expectation_mismatch");
    assert.equal(diagnostic?.snapshot.connector_suggestions?.[0]?.action, "refresh_credentials");
    assert.equal(JSON.stringify(diagnostic).includes("private-connector-note"), false);
  } finally {
    run.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
