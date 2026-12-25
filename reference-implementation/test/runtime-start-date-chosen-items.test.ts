// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A sync of chosen items (`resources` on the owner's run request) keeps the start date the owner set for the source.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { buildStoredCollectionScope, COLLECTION_SCOPE_STATE_KEY } from "../server/local-collection-scope.ts";
import {
  closeServer,
  createStartCaptureConnector,
  MINIMAL_MANIFEST,
  runTestConnector,
  setupConnector,
  startTestServer,
} from "./collection-profile.fixture.ts";

const SINCE = "2026-02-01T00:00:00.000Z";
const MANIFEST = {
  ...MINIMAL_MANIFEST,
  streams: [
    {
      consent_time_field: "sent_at",
      name: "messages",
      primary_key: ["id"],
      schema: {
        properties: {
          id: { type: "string" },
          sent_at: { format: "date-time", type: "string" },
          text: { type: "string" },
        },
        required: ["id"],
        type: "object",
      },
      semantics: "append_only",
    },
    ...MINIMAL_MANIFEST.streams,
  ],
};

async function startedStreams(t: TestContext, scope: { streams: Record<string, unknown>[] }): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), "start-date-chosen-items-"));
  const capturePath = join(dir, "start.json");
  const { cleanup, connectorPath } = createStartCaptureConnector(capturePath);
  const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
  t.after(async () => {
    await closeServer(server);
    cleanup();
    rmSync(dir, { force: true, recursive: true });
  });
  const { connectorId, ownerToken } = await setupConnector(server, server.asPort, MANIFEST);
  const result = await runTestConnector({
    connectorId,
    connectorPath,
    manifest: MANIFEST,
    ownerToken,
    persistState: true,
    rsUrl: `http://localhost:${server.rsPort}`,
    scope,
    state: { [COLLECTION_SCOPE_STATE_KEY]: buildStoredCollectionScope({ since: SINCE }, SINCE) },
  } as never);
  assert.equal(result.status, "succeeded");
  return JSON.parse(readFileSync(capturePath, "utf8")).scope.streams;
}

test("a sync of chosen items keeps the start date, also when it names its fields", async (t) => {
  assert.deepEqual(
    await startedStreams(t, {
      streams: [
        { fields: ["text"], name: "messages", resources: ["C1"] },
        { name: "items", resources: ["I1"] },
      ],
    }),
    [
      { fields: ["text", "id", "sent_at"], name: "messages", resources: ["C1"], time_range: { since: SINCE } },
      { name: "items", resources: ["I1"] },
    ]
  );
});

test("a time range the caller gave stands", async (t) => {
  const own = { name: "messages", time_range: { since: "2026-03-01T00:00:00.000Z" } };
  assert.deepEqual(await startedStreams(t, { streams: [own] }), [own]);
});
