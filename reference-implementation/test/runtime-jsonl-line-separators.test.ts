// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { runConnector } from "./helpers/run-bundled-connector.ts";
import { makeTemporaryDbPath } from "./helpers/temp-dir.ts";

// Placement writes the run's effective-authority record before spawn, so this
// spawn fixture needs a database.
before(() => initDb(makeTemporaryDbPath("jsonl-separators-db-")));
after(() => closeDb());

// U+2028 / U+2029 are valid unescaped inside a JSON string, but a connector
// that reads its input with `readline` (as connectors did) treats them as line
// ends and cuts the line in two. The runtime must therefore write them escaped.
const TYPED_ANSWER = "pass\u2028word\u2029tail";
const STATE_CURSOR = "cursor\u2028with-separator";

test("runConnector delivers START state and an interaction response containing U+2028/U+2029 whole", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-jsonl-sep-"));
  const stubPath = join(dir, "stub.js");
  const startOut = join(dir, "start.json");
  const responseOut = join(dir, "response.json");
  writeFileSync(
    stubPath,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      'const rl = require("node:readline").createInterface({ input: process.stdin, terminal: false });',
      "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
      "rl.on('line', (line) => {",
      "  let m;",
      "  try { m = JSON.parse(line); } catch (e) { process.stderr.write('unparseable line: ' + e.message); process.exit(3); }",
      "  if (m.type === 'START') {",
      `    fs.writeFileSync(${JSON.stringify(startOut)}, JSON.stringify(m.state));`,
      "    send({ type: 'INTERACTION', request_id: 'r1', kind: 'credentials', message: 'password?', timeout_seconds: 30 });",
      "  } else if (m.type === 'INTERACTION_RESPONSE') {",
      `    fs.writeFileSync(${JSON.stringify(responseOut)}, JSON.stringify(m.data));`,
      "    send({ type: 'DONE', status: 'succeeded', records_emitted: 0 });",
      "    rl.close();",
      "  }",
      "});",
      "",
    ].join("\n"),
    "utf8",
  );
  chmodSync(stubPath, 0o755);
  const manifest = {
    capabilities: { human_interaction: ["credentials"] },
    connector_id:
      "https://registry.pdpp.dev/connectors/test-jsonl-line-separators",
    runtime_requirements: {},
    streams: [
      {
        name: "noop",
        primary_key: "id",
        schema: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
      },
    ],
    version: "0.1.0",
  };
  try {
    const outcome = await runConnector({
      admitRunConnection: ({ connectorId, connectorInstanceId }) =>
        Promise.resolve({
          connectorId,
          connectorInstanceId: connectorInstanceId ?? "cin_jsonl_sep",
          ownerSubjectId: "owner_local",
        }),
      collectionMode: "full_refresh",
      connectorConfigStore: { getActiveRevision: () => Promise.resolve(null) },
      connectorId: manifest.connector_id,
      connectorPath: stubPath,
      detailGapStore: {
        listPendingGaps: () => Promise.resolve([]),
        markGapStatus: () => Promise.resolve(null),
        upsertPendingGap: () => Promise.resolve(null),
      },
      installedConnectorKeys: [],
      manifest,
      onInteraction: (message: unknown) => ({
        data: { password: TYPED_ANSWER },
        request_id: (message as { request_id?: string }).request_id,
        status: "success",
        type: "INTERACTION_RESPONSE",
      }),
      onProgress: () => {},
      ownerToken: "test-owner-token",
      rsUrl: "http://127.0.0.1:1",
      state: { noop: { cursor: STATE_CURSOR } },
    } as Parameters<typeof runConnector>[0]);
    assert.equal((outcome as { status?: unknown }).status, "succeeded");
    assert.deepEqual(JSON.parse(readFileSync(startOut, "utf8")), {
      noop: { cursor: STATE_CURSOR },
    });
    assert.deepEqual(JSON.parse(readFileSync(responseOut, "utf8")), {
      password: TYPED_ANSWER,
    });
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
