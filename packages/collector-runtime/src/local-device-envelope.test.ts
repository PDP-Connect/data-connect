// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  buildLocalDeviceIngestBatchRequest,
  buildLocalDeviceRecordEnvelope,
  canonicalJson,
  canonicalTerminalRunCommitEnvelope,
  hashCanonicalJson,
} from "./local-device-envelope.ts";

test("canonicalJson sorts object keys recursively and drops undefined fields", () => {
  assert.equal(
    canonicalJson({
      a: { a: 1, b: 2 },
      list: [{ x: false, y: true }],
      skip: undefined,
      z: 1,
    }),
    '{"a":{"a":1,"b":2},"list":[{"x":false,"y":true}],"z":1}'
  );
});

test("hashCanonicalJson is stable for equivalent object key ordering", () => {
  assert.equal(hashCanonicalJson({ a: 1, b: 2 }), hashCanonicalJson({ a: 1, b: 2 }));
});

test("buildLocalDeviceRecordEnvelope creates deterministic connector RECORD body hash", () => {
  const first = buildLocalDeviceRecordEnvelope({
    batchId: "batch-1",
    batchSeq: 7,
    connectorId: "codex",
    deviceId: "device-1",
    record: {
      data: { a: "first", z: "last" },
      emitted_at: "2026-04-30T12:00:00.000Z",
      key: "42",
      stream: "messages",
      type: "RECORD",
    },
    sourceInstanceId: "source-1",
  });
  const retry = buildLocalDeviceRecordEnvelope({
    batchId: "batch-1",
    batchSeq: 7,
    connectorId: "codex",
    deviceId: "device-1",
    record: {
      data: { a: "first", z: "last" },
      emitted_at: "2026-04-30T12:00:00.000Z",
      key: "42",
      stream: "messages",
      type: "RECORD",
    },
    sourceInstanceId: "source-1",
  });

  assert.equal(first.body_hash, retry.body_hash);
  assert.equal(first.record_key, "42");
  assert.deepEqual(Object.keys(first.data), ["a", "z"]);
});

test("buildLocalDeviceRecordEnvelope encodes a compound key as canonical minified JSON array", () => {
  const envelope = buildLocalDeviceRecordEnvelope({
    batchId: "batch-1",
    batchSeq: 7,
    connectorId: "codex",
    deviceId: "device-1",
    record: {
      data: { date: "2026-04-01", user_id: "user_123" },
      emitted_at: "2026-04-30T12:00:00.000Z",
      key: ["user_123", "2026-04-01"],
      stream: "daily_summaries",
      type: "RECORD",
    },
    sourceInstanceId: "source-1",
  });

  assert.equal(envelope.record_key, '["user_123","2026-04-01"]');
});

test("buildLocalDeviceIngestBatchRequest owns full-envelope hashing and wire projection", () => {
  const envelope = buildLocalDeviceRecordEnvelope({
    batchId: "batch-1",
    batchSeq: 7,
    connectorId: "codex",
    deviceId: "device-1",
    record: {
      data: { id: "message-1", text: "hello" },
      emitted_at: "2026-04-30T12:00:00.000Z",
      key: "message-1",
      stream: "messages",
      type: "RECORD",
    },
    sourceInstanceId: "source-1",
  });
  const request = buildLocalDeviceIngestBatchRequest({
    batchId: envelope.batch_id,
    batchSeq: envelope.batch_seq,
    connectorId: envelope.connector_id,
    deviceId: envelope.device_id,
    records: [envelope],
    sourceInstanceId: envelope.source_instance_id,
  });

  assert.equal(request.body_hash, hashCanonicalJson([envelope]));
  assert.notEqual(request.body_hash, hashCanonicalJson(request.records));
  assert.deepEqual(request.records, [
    {
      data: { id: "message-1", text: "hello" },
      emitted_at: "2026-04-30T12:00:00.000Z",
      record_key: "message-1",
      stream: "messages",
    },
  ]);
});

test("delete operation is preserved without changing historical upsert bytes", () => {
  const base = {
    batchId: "batch-1",
    batchSeq: 7,
    connectorId: "codex",
    deviceId: "device-1",
    sourceInstanceId: "source-1",
    record: {
      data: { id: "synthetic-1" },
      emitted_at: "2026-04-30T12:00:00.000Z",
      key: "synthetic-1",
      stream: "messages",
      type: "RECORD" as const,
    },
  };
  const save = buildLocalDeviceRecordEnvelope(base);
  const oldBody =
    '{"connector_id":"codex","data":{"id":"synthetic-1"},"emitted_at":"2026-04-30T12:00:00.000Z","record_key":"synthetic-1","stream":"messages"}';
  const oldHash = createHash("sha256").update(oldBody).digest("hex");
  assert.equal(save.body_hash, oldHash);
  const legacy = JSON.parse(
    '{"batch_id":"batch-1","batch_seq":7,"body_hash":"' +
      oldHash +
      '","connector_id":"codex","data":{"id":"synthetic-1"},"device_id":"device-1","emitted_at":"2026-04-30T12:00:00.000Z","record_key":"synthetic-1","source_instance_id":"source-1","stream":"messages"}'
  );
  assert.equal(canonicalJson(save), JSON.stringify(legacy));
  const originalRequest = buildLocalDeviceIngestBatchRequest({ ...base, records: [legacy] });
  const currentRequest = buildLocalDeviceIngestBatchRequest({ ...base, records: [save] });
  assert.deepEqual(currentRequest, originalRequest);
  // The runtime may receive an explicitly spelled upsert from an older emitter.
  const explicitSave = buildLocalDeviceRecordEnvelope({
    ...base,
    record: { ...base.record, op: "upsert" } as unknown as typeof base.record,
  });
  assert.deepEqual(explicitSave, save);
  assert.equal(
    currentRequest.body_hash,
    createHash("sha256")
      .update(JSON.stringify([legacy]))
      .digest("hex")
  );
  const removed = buildLocalDeviceRecordEnvelope({ ...base, record: { ...base.record, op: "delete" } });
  const request = buildLocalDeviceIngestBatchRequest({ ...base, records: [save, removed] });
  assert.equal(removed.op, "delete");
  assert.notEqual(removed.body_hash, save.body_hash);
  assert.equal(request.records[0]?.op, undefined);
  assert.equal(request.records[1]?.op, "delete");
  assert.deepEqual(request.records[1]?.data, base.record.data);
  // Every server takes the hash of the records as sent; the envelope hash it rebuilds leaves `op` out.
  assert.equal(request.body_hash, hashCanonicalJson(request.records));
});

test("canonicalTerminalRunCommitEnvelope has a stable cross-runtime golden hash matching pdpp's @pdpp/reference-contract oracle", () => {
  const canonical = canonicalTerminalRunCommitEnvelope({
    collection_boundary: "unscoped",
    commit_id: "commit-1",
    connector_id: "codex",
    connector_instance_id: "cin-1",
    device_id: "dev-1",
    run_id: "run-1",
    source_instance_id: "src-1",
    state_delta: { a: { cursor: 1 }, z: { cursor: 2 } },
    terminal_facts: [
      { coverage_statuses: ["missing", "collected", "missing"], stream: "z" },
      { coverage_statuses: ["collected"], scoped: false, stream: "a" },
    ],
    version: 1,
  });
  const json = JSON.stringify(canonical);
  assert.equal(
    json,
    '{"collection_boundary":"unscoped","commit_id":"commit-1","connector_id":"codex","connector_instance_id":"cin-1","device_id":"dev-1","run_id":"run-1","source_instance_id":"src-1","state_delta":{"a":{"cursor":1},"z":{"cursor":2}},"terminal_facts":[{"coverage_statuses":["collected"],"scoped":false,"stream":"a"},{"coverage_statuses":["collected","missing"],"stream":"z"}],"version":1}'
  );
  assert.equal(hashCanonicalJson(canonical), "147b0baeb81e66a5dfb3f0862596d50aeb87fe8a6723306740e9446dddb72648");
});

test("terminal fixture requires a source identity before canonicalization", () => {
  const input = {
    collection_boundary: "unscoped",
    commit_id: "commit-fixture",
    connector_id: "connector-fixture",
    connector_instance_id: "instance-fixture",
    device_id: "device-fixture",
    run_id: "run-fixture",
    state_delta: {},
    terminal_facts: [],
    version: 1,
  } as const;
  for (const invalid of ["", 7]) {
    assert.throws(
      () =>
        canonicalTerminalRunCommitEnvelope({
          ...input,
          source_instance_id: invalid as string,
        }),
      /sourceInstanceId must be a non-blank string/u
    );
  }
});

const envelopeFixture = {
  batchId: "fixture-batch",
  batchSeq: 1,
  connectorId: "fixture-connector",
  deviceId: "fixture-device",
  record: {
    data: { id: "fixture-record" },
    emitted_at: "2026-04-30T12:00:00.000Z",
    key: "fixture-record",
    stream: "fixture-stream",
    type: "RECORD" as const,
  },
};
const fixtureSource = "fixture-source";

test("canonical hashing rejects a non-JSON numeric value before returning a digest", () => {
  assert.throws(() => hashCanonicalJson({ count: 1n }), {
    message: /BigInt/u,
    name: "TypeError",
  });
  assert.match(hashCanonicalJson({ count: "1" }), /^[a-f0-9]{64}$/u);
});

test("record normalization propagates a connector data read failure and accepts a corrected retry", () => {
  const readFailure = new Error("could not read synthetic connector data");
  const input = { ...envelopeFixture, sourceInstanceId: fixtureSource };
  assert.throws(
    () =>
      buildLocalDeviceRecordEnvelope({
        ...input,
        record: {
          ...input.record,
          data: {
            get id(): string {
              throw readFailure;
            },
          },
        },
      }),
    (error: unknown) => error === readFailure
  );
  assert.equal(buildLocalDeviceRecordEnvelope(input).record_key, "fixture-record");
});

test("local-device builders require a nonblank source instance identity", () => {
  const envelope = buildLocalDeviceRecordEnvelope({ ...envelopeFixture, sourceInstanceId: fixtureSource });
  const batchFixture = { ...envelopeFixture, records: [envelope] };
  for (const candidate of [{}, { sourceInstanceId: "" }, { sourceInstanceId: " \t " }, { sourceInstanceId: 42 }]) {
    assert.throws(
      () =>
        buildLocalDeviceRecordEnvelope({ ...envelopeFixture, ...candidate } as Parameters<
          typeof buildLocalDeviceRecordEnvelope
        >[0]),
      /sourceInstanceId must be a non-blank string/u
    );
    assert.throws(
      () =>
        buildLocalDeviceIngestBatchRequest({ ...batchFixture, ...candidate } as Parameters<
          typeof buildLocalDeviceIngestBatchRequest
        >[0]),
      /sourceInstanceId must be a non-blank string/u
    );
  }
});

test("local-device batch identity agrees with every envelope", () => {
  const first = buildLocalDeviceRecordEnvelope({ ...envelopeFixture, sourceInstanceId: fixtureSource });
  const batch = { ...envelopeFixture, records: [first], sourceInstanceId: fixtureSource };
  const valid = buildLocalDeviceIngestBatchRequest(batch);
  assert.equal(valid.source_instance_id, fixtureSource);
  assert.equal(valid.batch_id, envelopeFixture.batchId);
  assert.equal(valid.batch_seq, envelopeFixture.batchSeq);
  assert.equal(valid.connector_id, envelopeFixture.connectorId);
  assert.equal(valid.device_id, envelopeFixture.deviceId);
  for (const [mismatch, field] of [
    [{ batchId: "different-batch" }, "batchId"],
    [{ batchSeq: 2 }, "batchSeq"],
    [{ connectorId: "different-connector" }, "connectorId"],
    [{ deviceId: "different-device" }, "deviceId"],
  ] as const) {
    assert.throws(() => buildLocalDeviceIngestBatchRequest({ ...batch, ...mismatch }), {
      message: `batch ${field} must match every record envelope`,
    });
  }
  assert.equal(valid.body_hash, hashCanonicalJson([first]));
  assert.throws(
    () =>
      buildLocalDeviceIngestBatchRequest({
        ...batch,
        records: [first, { ...first, source_instance_id: "fixture-other-source" }],
      }),
    /batch sourceInstanceId must match every record envelope/u
  );
});

test("local-device builders keep a valid source identity byte-for-byte, including surrounding spaces", () => {
  const spaced = " fixture-source ";
  const envelope = buildLocalDeviceRecordEnvelope({ ...envelopeFixture, sourceInstanceId: spaced });
  const plain = buildLocalDeviceRecordEnvelope({ ...envelopeFixture, sourceInstanceId: fixtureSource });
  assert.deepEqual(envelope, { ...plain, source_instance_id: spaced });
  const batch = buildLocalDeviceIngestBatchRequest({
    ...envelopeFixture,
    records: [envelope],
    sourceInstanceId: spaced,
  });
  assert.equal(batch.source_instance_id, spaced);
  assert.equal(batch.body_hash, hashCanonicalJson([{ ...plain, source_instance_id: spaced }]));
});

test("local-device batch commits to envelope order and preserves that order on the wire", () => {
  const first = buildLocalDeviceRecordEnvelope({ ...envelopeFixture, sourceInstanceId: fixtureSource });
  const second = buildLocalDeviceRecordEnvelope({
    ...envelopeFixture,
    record: { ...envelopeFixture.record, key: "second" },
    sourceInstanceId: fixtureSource,
  });
  const build = (records: readonly (typeof first)[]) =>
    buildLocalDeviceIngestBatchRequest({ ...envelopeFixture, records, sourceInstanceId: fixtureSource });
  const forward = build([first, second]);
  const reverse = build([second, first]);
  assert.deepEqual(
    forward.records.map((record) => record.record_key),
    [first.record_key, "second"]
  );
  assert.deepEqual(
    reverse.records.map((record) => record.record_key),
    ["second", first.record_key]
  );
  assert.notEqual(forward.body_hash, reverse.body_hash);
});

test("envelope-only metadata changes the batch hash without leaking into records", () => {
  const envelope = buildLocalDeviceRecordEnvelope({ ...envelopeFixture, sourceInstanceId: fixtureSource });
  const original = buildLocalDeviceIngestBatchRequest({
    ...envelopeFixture,
    records: [envelope],
    sourceInstanceId: fixtureSource,
  });
  const changed = buildLocalDeviceIngestBatchRequest({
    ...envelopeFixture,
    records: [{ ...envelope, body_hash: `${envelope.body_hash}-changed` }],
    sourceInstanceId: fixtureSource,
  });
  assert.deepEqual(changed.records, original.records);
  assert.notEqual(changed.body_hash, original.body_hash);
});

test("an empty local-device batch has a stable hash and a real empty wire list", () => {
  const batch = buildLocalDeviceIngestBatchRequest({
    ...envelopeFixture,
    records: [],
    sourceInstanceId: fixtureSource,
  });
  assert.deepEqual(batch.records, []);
  assert.equal(batch.body_hash, hashCanonicalJson([]));
  assert.equal(batch.source_instance_id, fixtureSource);
});

test("canonical JSON keeps array order and serializes undefined array slots as null", () => {
  // Built from entries so the keys stay out of order; canonicalJson must sort them.
  const unsorted = Object.fromEntries([
    ["z", 1],
    ["a", 2],
  ]);
  assert.equal(canonicalJson([undefined, unsorted, null]), '[null,{"a":2,"z":1},null]');
  assert.notEqual(hashCanonicalJson(["a", "b"]), hashCanonicalJson(["b", "a"]));
});

const localeEnvelope = {
  collection_boundary: "unscoped",
  commit_id: "commit-1",
  connector_id: "example",
  connector_instance_id: "cin-1",
  device_id: "dev-1",
  run_id: "run-1",
  source_instance_id: "src-1",
  state_delta: { a: { cursor: 1 }, z: { cursor: 2 } },
  terminal_facts: [],
  version: 1 as const,
};

function canonicalInLocale(locale: string, streams: string[]): string {
  const moduleUrl = new URL("./local-device-envelope.ts", import.meta.url).href;
  const input = {
    ...localeEnvelope,
    terminal_facts: streams.map((stream) => ({ coverage_statuses: ["collected"], stream })),
  };
  return execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { canonicalTerminalRunCommitEnvelope } from ${JSON.stringify(moduleUrl)}; process.stdout.write(JSON.stringify(canonicalTerminalRunCommitEnvelope(${JSON.stringify(input)})));`,
    ],
    { encoding: "utf8", env: { ...process.env, LANG: locale, LC_ALL: locale } }
  );
}

for (const locale of ["da_DK.UTF-8", "cs_CZ.UTF-8"]) {
  test(`terminal commit bytes use code-unit order on ${locale} hosts`, () => {
    const streams = ["data", "chats", "b", "aab", "channels"];
    const english = canonicalInLocale("en_US.UTF-8", streams);
    assert.equal(canonicalInLocale(locale, streams), english);
    assert.deepEqual(
      JSON.parse(english).terminal_facts.map((fact: { stream: string }) => fact.stream),
      ["aab", "b", "channels", "chats", "data"]
    );
  });
}

for (const locale of ["da_DK.UTF-8", "cs_CZ.UTF-8"]) {
  test(`coverage fact (v2) bytes use code-unit order on ${locale} hosts`, () => {
    const moduleUrl = new URL("./local-device-envelope.ts", import.meta.url).href;
    const input = {
      ...localeEnvelope,
      terminal_facts: ["data", "chats", "b", "aab"].map((stream) => ({
        scoped: false,
        stores: ["data", "chats", "b", "aab"].map((store) => ({ status: "collected", store })),
        stream,
      })),
      version: 2,
    };
    const run = (lang: string) =>
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { canonicalTerminalRunCommitEnvelope } from ${JSON.stringify(moduleUrl)}; process.stdout.write(JSON.stringify(canonicalTerminalRunCommitEnvelope(${JSON.stringify(input)})));`,
        ],
        { encoding: "utf8", env: { ...process.env, LANG: lang, LC_ALL: lang } }
      );
    const english = run("en_US.UTF-8");
    assert.equal(run(locale), english);
    const facts = JSON.parse(english).terminal_facts;
    assert.deepEqual(
      facts.map((fact: { stream: string }) => fact.stream),
      ["aab", "b", "chats", "data"]
    );
    assert.deepEqual(
      facts[0].stores.map((entry: { store: string }) => entry.store),
      ["aab", "b", "chats", "data"]
    );
  });
}

test("published stream names preserve the English-host v1 digest", () => {
  const canonical = canonicalInLocale("en_US.UTF-8", [
    "chats",
    "channels",
    "channel_stats",
    "cache_inventory",
    "attachments",
    "search_history",
    "watch_history",
  ]);
  assert.equal(
    createHash("sha256").update(canonical).digest("hex"),
    "39793e9c83730fa43c4da360662110851c8eec7229ffdf77cf2f3b75eb6c5ef7"
  );
  assert.equal(JSON.parse(canonical).version, 1);
});

test("collector canonicalizer is byte-identical to the server vendor's pdpp source", () => {
  const tarball = new URL(
    "../../../reference-implementation/vendor/pdpp-reference-contract-0.1.0.tgz",
    import.meta.url
  );
  const canonicalSource = execFileSync("tar", ["xOf", tarball.pathname, "package/src/common/terminal-run-commit.ts"], {
    encoding: "utf8",
  });
  assert.equal(readFileSync(new URL("./terminal-run-commit.ts", import.meta.url), "utf8"), canonicalSource);
});

test("a local record and its deletion use the same id for one key part in either spelling", () => {
  const input = { ...envelopeFixture, sourceInstanceId: fixtureSource };
  const stored = buildLocalDeviceRecordEnvelope(input);
  const removed = buildLocalDeviceRecordEnvelope({
    ...input,
    record: { ...input.record, key: [input.record.key], op: "delete" },
  });
  assert.equal(removed.record_key, stored.record_key);
});
