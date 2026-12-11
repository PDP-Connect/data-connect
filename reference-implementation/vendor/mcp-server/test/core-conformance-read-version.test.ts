// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

const observerUrl = new URL("../../../examples/core-conformance-read-version.mjs", import.meta.url);
const { readVersionObservations } = await import(observerUrl.href);
const recordsPath = "/v1/streams/fixture_stream/records";
const missingRequest = /Version observation 2 requires exactly one fresh GET/u;
const unexpectedRequest = /Version observation 1 requires exactly one fresh GET/u;

function setup() {
  const requests: { method: string; path: string; headers: { "pdpp-version": string } }[] = [];
  const configuredIds: string[] = [];
  return {
    configuredIds,
    fixture: {
      configure({ records }: { records: readonly { id: string }[] }) {
        const [record] = records;
        assert.ok(record);
        configuredIds.push(record.id);
      },
      requestLog: () => requests.slice(),
    },
    request(method = "GET", path = recordsPath) {
      requests.push({ method, path, headers: { "pdpp-version": `request-${requests.length + 1}` } });
    },
  };
}

function toolResult(id: string | undefined) {
  assert.ok(id);
  return { structuredContent: { data: { data: [{ id }] } } };
}

test("version diagnostic rejects cached output that sends no new request", async () => {
  const { configuredIds, fixture, request } = setup();
  await assert.rejects(
    readVersionObservations(fixture, () => {
      if (configuredIds.length === 1) {
        request();
      }
      return toolResult(configuredIds[0]);
    }),
    missingRequest
  );
});

test("version diagnostic attributes each fresh request to its distinct record", async () => {
  const { configuredIds, fixture, request } = setup();
  const results = await readVersionObservations(fixture, (stream: string) => {
    assert.equal(stream, "fixture_stream");
    request();
    // The second call sends a request but returns the prior response's record.
    return toolResult(configuredIds.length === 2 ? configuredIds[0] : configuredIds.at(-1));
  });
  assert.equal(new Set(configuredIds).size, 4);
  assert.deepEqual(results, [
    { providedVersion: "0.1", requestedVersion: "request-1", accepted: true, handedOutRecord: true },
    { providedVersion: null, requestedVersion: "request-2", accepted: true, handedOutRecord: false },
    { providedVersion: "0.1.0", requestedVersion: "request-3", accepted: true, handedOutRecord: true },
    { providedVersion: ["0.1", "0.1"], requestedVersion: "request-4", accepted: true, handedOutRecord: true },
  ]);
});

test("version diagnostic requires exactly one GET to the fixture stream", async () => {
  const setupDuplicate = setup();
  await assert.rejects(
    readVersionObservations(setupDuplicate.fixture, () => {
      setupDuplicate.request();
      setupDuplicate.request();
      return toolResult(setupDuplicate.configuredIds[0]);
    }),
    unexpectedRequest
  );
  const wrongStream = setup();
  await assert.rejects(
    readVersionObservations(wrongStream.fixture, () => {
      wrongStream.request("GET", "/v1/streams/other/records");
      return toolResult(wrongStream.configuredIds[0]);
    }),
    unexpectedRequest
  );
  const wrongMethod = setup();
  await assert.rejects(
    readVersionObservations(wrongMethod.fixture, () => {
      wrongMethod.request("HEAD");
      return toolResult(wrongMethod.configuredIds[0]);
    }),
    unexpectedRequest
  );
});
