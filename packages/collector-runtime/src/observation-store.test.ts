// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { LocalObservationIdentity, LocalObservationRecordInput } from "./observation-store.ts";
import {
  LocalObservationStore,
  OBSERVATION_RUNS_PER_DIRECTORY,
  OBSERVATION_RUNS_PER_SOURCE,
} from "./observation-store.ts";

const POSIX_ONLY = process.getuid === undefined ? "owner-local POSIX file permissions unavailable" : false;

function withState(fn: (identity: LocalObservationIdentity, directory: string, file: string) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pdpp-observation-test-")));
  const directory = join(root, "collector-observations");
  try {
    fn(
      {
        baseUrl: "https://fixture.invalid/cell-a",
        connectorId: "fixture-connector",
        deviceId: "fixture-device",
        queuePath: join(root, "collector-outbox.sqlite"),
        sourceInstanceId: "fixture-source",
      },
      directory,
      join(directory, "runs.sqlite")
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

function record(runId: string): LocalObservationRecordInput {
  return {
    descriptors: { expectations: [], rules: [], steps: [] },
    doneBasis: ["retired", "current"],
    runId,
    snapshot: {
      defects: [],
      facts: [
        {
          attrs: { kind: "auth_failure" },
          fact: "provider_message",
          id: "retired",
          retired: true,
          type: "OBSERVATION",
        },
        {
          attrs: { kind: "other" },
          fact: "provider_message",
          id: "current",
          resolves: ["retired"],
          retired: false,
          type: "OBSERVATION",
        },
      ],
      truncated: false,
    },
  };
}

test("a private observation run and its retirement survive reopen, without refreshing a replay or touching the outbox", {
  skip: POSIX_ONLY,
}, () => {
  withState((identity, directory, file) => {
    const first = new LocalObservationStore(identity);
    const input = record("first");
    try {
      const extra = { ...input, rawLine: "not-a-diagnostic-field" };
      first.put(extra);
      const original = first.latest();
      assert.ok(original);
      first.put(record("second"));
      const [firstFact] = input.snapshot.facts;
      assert.ok(firstFact);
      const { retired, ...wire } = firstFact;
      const reordered = { retired, ...wire };
      first.put({ ...input, snapshot: { ...input.snapshot, facts: [reordered, ...input.snapshot.facts.slice(1)] } });
      assert.equal(first.latest()?.runId, "second");
      assert.deepEqual(first.get("first"), original);
      assert.throws(() => first.put({ ...input, doneBasis: ["current"] }), { code: "record_conflict" });
      assert.deepEqual(first.get("first"), original);
    } finally {
      first.close();
    }
    const reader = new LocalObservationStore({ ...identity, baseUrl: `${identity.baseUrl}/` }, { readOnly: true });
    try {
      const restored = reader.get("first");
      assert.ok(restored);
      assert.equal(restored.diagnosis.category, "unknown");
      assert.deepEqual(
        restored.snapshot.facts.map(({ id, retired }) => [id, retired]),
        [
          ["retired", true],
          ["current", false],
        ]
      );
      assert.throws(() => reader.put(record("reader-write")), { code: "storage_unavailable" });
    } finally {
      reader.close();
    }
    assert.equal(statSync(directory).mode % 0o1000, 0o700);
    assert.equal(statSync(file).mode % 0o1000, 0o600);
    assert.equal(existsSync(identity.queuePath), false);
    const disk = new DatabaseSync(file, { readOnly: true });
    try {
      const row = disk.prepare("SELECT payload_json FROM observation_runs WHERE run_id = ?").get("first");
      assert.equal(typeof row?.payload_json, "string");
      assert.doesNotMatch(String(row?.payload_json), /not-a-diagnostic-field|diagnosis/u);
      assert.equal(disk.prepare("SELECT 1 FROM sqlite_master WHERE name = 'local_device_outbox'").get(), undefined);
    } finally {
      disk.close();
    }
  });
});

test("identity, latest order and retention are independently scoped and globally bounded", { skip: POSIX_ONLY }, () => {
  withState((identity, _directory, file) => {
    const original = new LocalObservationStore(identity);
    const separate = [
      { ...identity, baseUrl: "https://fixture.invalid/cell-b" },
      { ...identity, deviceId: "fixture-other-device" },
      { ...identity, sourceInstanceId: "fixture-other-source" },
      { ...identity, connectorId: "fixture-other-connector" },
    ];
    try {
      original.put(record("only-original"));
      for (const lane of separate) {
        const other = new LocalObservationStore(lane);
        try {
          assert.equal(other.get("only-original"), null);
          other.put(record("same-run-id"));
          assert.equal(other.latest()?.runId, "same-run-id");
        } finally {
          other.close();
        }
      }
      assert.equal(original.get("same-run-id"), null);
      for (let n = 0; n < OBSERVATION_RUNS_PER_SOURCE + 1; n += 1) {
        original.put(record(`run-${n}`));
      }
      assert.equal(original.get("run-0"), null);
      assert.equal(original.get("run-1")?.runId, "run-1");
      assert.equal(original.latest()?.runId, `run-${OBSERVATION_RUNS_PER_SOURCE}`);
      for (let n = 0; n < OBSERVATION_RUNS_PER_DIRECTORY + 1; n += 1) {
        const other = new LocalObservationStore({ ...identity, sourceInstanceId: `additional-${n}` });
        try {
          other.put(record(`extra-${n}`));
        } finally {
          other.close();
        }
      }
    } finally {
      original.close();
    }
    const disk = new DatabaseSync(file, { readOnly: true });
    try {
      const count = disk.prepare("SELECT COUNT(*) AS n FROM observation_runs").get()?.n;
      assert.equal(count, OBSERVATION_RUNS_PER_DIRECTORY);
      assert.equal(disk.prepare("SELECT 1 FROM observation_runs WHERE run_id = 'extra-0'").get(), undefined);
      assert.ok(
        disk.prepare("SELECT 1 FROM observation_runs WHERE run_id = ?").get(`extra-${OBSERVATION_RUNS_PER_DIRECTORY}`)
      );
    } finally {
      disk.close();
    }
  });
});

test("the reader does not create state and a stale or non-private file is never used", { skip: POSIX_ONLY }, () => {
  withState((identity, directory, file) => {
    assert.throws(() => new LocalObservationStore(identity, { readOnly: true }), { code: "storage_unavailable" });
    assert.equal(existsSync(directory), false);
    new LocalObservationStore(identity).close();
    chmodSync(file, 0o644);
    assert.throws(() => new LocalObservationStore(identity), { code: "storage_unavailable" });
    chmodSync(file, 0o600);
    const outsideFixture = join(dirname(directory), "not-an-observation-store");
    writeFileSync(outsideFixture, "inert");
    symlinkSync(outsideFixture, `${file}-journal`);
    assert.throws(() => new LocalObservationStore(identity), { code: "storage_unavailable" });
  });
});

test("the local store rejects an invalid bounded record without modifying the latest run", { skip: POSIX_ONLY }, () => {
  withState((identity) => {
    const store = new LocalObservationStore(identity);
    try {
      store.put(record("good"));
      const incoming = record("too-many");
      assert.throws(() => store.put({ ...incoming, doneBasis: Array.from({ length: 257 }, () => "other") }), {
        code: "record_invalid",
      });
      assert.equal(store.latest()?.runId, "good");
      assert.equal(store.get("too-many"), null);
    } finally {
      store.close();
    }
  });
});
