// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Collection Profile Conformance Tests
 *
 * Scope and START tests live here. Other cases run in the sibling
 * collection-profile-*.test.ts files.
 *
 * Tests the connector runtime protocol against the normative requirements
 * in spec-collection-profile.md. These tests verify:
 *
 * 1. START message: runtime sends correct shape, connector receives it
 * 2. RECORD processing: records are ingested to the RS
 * 3. STATE handling: checkpoints committed only on successful DONE
 * 4. DONE message: runtime gates state persistence on DONE status
 * 5. Binding matching: runtime rejects connectors with unsatisfied bindings
 * 6. SKIP_RESULT: runtime handles intentional stream skips
 * 7. single_use: STATE not persisted for single_use runs
 * 8. Scope enforcement: START.scope does not exceed the grant
 *
 * Status: Normative conformance tests (derived from spec requirements)
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadSyncState } from "../runtime/index.ts";
import { buildStoredCollectionScope, COLLECTION_SCOPE_STATE_KEY } from "../server/local-collection-scope.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import {
  MINIMAL_MANIFEST,
  asRecord,
  checkpointSummaryOf,
  closeServer,
  createStartCaptureConnector,
  createTestConnector,
  fetchJson,
  fetchRecords,
  requireRunId,
  runTestConnector,
  setupConnector,
  startOwnedServer,
  startTestServer,
  closeTrackedTestServers,
  withTestSourceDeclaration,
  type RsRecordsPage,
  type TimelineBody,
} from "./collection-profile.fixture.ts";

function createCollectionModeBranchConnector() {
  const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-collection-mode-branch-"));
  const connectorPath = join(tmpDir, "connector.mjs");

  const script = `
import { createInterface } from 'readline';

const rl = createInterface({ input: process.stdin, terminal: false });

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  const mode = msg.collection_mode;
  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: 'mode_' + mode,
    data: { id: 'mode_' + mode, value: mode },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`;

  writeFileSync(connectorPath, script, "utf-8");
  return { cleanup: () => rmSync(tmpDir, { force: true, recursive: true }), connectorPath };
}

function createScopeBranchConnector() {
  const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-scope-branch-"));
  const connectorPath = join(tmpDir, "connector.mjs");

  const script = `
import { createInterface } from 'readline';

const rl = createInterface({ input: process.stdin, terminal: false });

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  const stream = msg.scope?.streams?.find((candidate) => candidate.name === 'items') || null;
  const resources = Array.isArray(stream?.resources) ? stream.resources : [];
  const since = stream?.time_range?.since || 'none';
  const recordId = resources[0] || 'scope_default';

  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: recordId,
    data: {
      id: recordId,
      value: resources.join(','),
      since,
      source_updated_at: since,
    },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`;

  writeFileSync(connectorPath, script, "utf-8");
  return { cleanup: () => rmSync(tmpDir, { force: true, recursive: true }), connectorPath };
}

function createScopeFieldsBranchConnector() {
  const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-scope-fields-branch-"));
  const connectorPath = join(tmpDir, "connector.mjs");

  const script = `
import { createInterface } from 'readline';

const rl = createInterface({ input: process.stdin, terminal: false });

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;

  const stream = msg.scope?.streams?.find((candidate) => candidate.name === 'items') || null;
  const fields = Array.isArray(stream?.fields) ? stream.fields : [];
  const hasNormalizedFields =
    fields.includes('value')
    && fields.includes('id')
    && fields.includes('must_have')
    && fields.includes('source_updated_at');

  process.stdout.write(JSON.stringify({
    type: 'RECORD',
    stream: 'items',
    key: hasNormalizedFields ? 'normalized_fields' : 'raw_fields',
    data: {
      id: hasNormalizedFields ? 'normalized_fields' : 'raw_fields',
      value: fields.join(','),
      must_have: hasNormalizedFields ? 'present' : 'missing',
      source_updated_at: '2026-01-01T00:00:00Z',
    },
    emitted_at: new Date().toISOString(),
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'DONE',
    status: 'succeeded',
    records_emitted: 1,
  }) + '\\n');
  rl.close();
  process.exit(0);
});
`;

  writeFileSync(connectorPath, script, "utf-8");
  return { cleanup: () => rmSync(tmpDir, { force: true, recursive: true }), connectorPath };
}

test("a never-run connector has unresolved connection health", async () => {
  const server = await startTestServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    dbPath: ":memory:",
    quiet: true,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const registration = await fetchJson(`${asUrl}/connectors`, {
      body: JSON.stringify(withTestSourceDeclaration(MINIMAL_MANIFEST)),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.ok(
      [200, 201].includes(registration.status),
      `connector registration failed: ${JSON.stringify(registration.body)}`
    );
    const detail = await fetchJson(`${asUrl}/_ref/connectors/${encodeURIComponent(MINIMAL_MANIFEST.connector_id)}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.connection_resolution, "unresolved");
    assert.equal(detail.body.connection_health, null);
  } finally {
    await closeServer(server);
  }
});

test("Collection Profile conformance", async (t) => {
  t.after(closeTrackedTestServers);

  // ── 1. RECORD processing ──

  await t.test("runtime sends spec-shaped START with non-empty scope and no legacy config", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-start-capture-"));
    const capturePath = join(tmpDir, "start.json");
    const { connectorPath, cleanup } = createStartCaptureConnector(capturePath);
    // MINIMAL_MANIFEST's stream has no consent_time_field, so START must not
    // carry a time_range for it (Collection Profile 5.1).
    const scope = { streams: [{ fields: ["id"], name: "items" }] };

    try {
      const result = await runTestConnector({
        collectionMode: "incremental",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        scope,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      const captured = JSON.parse(readFileSync(capturePath, "utf8"));
      assert.equal(captured.type, "START");
      assert.deepEqual(captured.scope, scope);
      assert.equal(captured.collection_mode, "incremental");
      assert.equal(captured.state, null);
      assert.deepEqual(captured.bindings, {
        browser: {},
        filesystem: {},
        network: {},
      });
      assert.ok(!("config" in captured), "legacy START.config should be absent");
    } finally {
      cleanup();
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  await t.test("incremental runs pass prior state through START", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-start-state-capture-"));
    const capturePath = join(tmpDir, "start.json");
    const { connectorPath, cleanup } = createStartCaptureConnector(capturePath);
    const previousState = { items: { cursor: "" } };

    try {
      const result = await runTestConnector({
        collectionMode: "incremental",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        scope: { streams: [{ name: "items" }] },
        state: previousState,
      });

      assert.equal(result.status, "succeeded");
      const captured = JSON.parse(readFileSync(capturePath, "utf8"));
      assert.equal(captured.type, "START");
      assert.equal(captured.collection_mode, "incremental");
      assert.deepEqual(captured.state, previousState);
      assert.ok(!("config" in captured), "legacy START.config should be absent");
    } finally {
      cleanup();
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  await t.test("single_use runs ignore provided prior state and pass null through START", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-start-single-use-state-capture-"));
    const capturePath = join(tmpDir, "start.json");
    const { connectorPath, cleanup } = createStartCaptureConnector(capturePath);
    const previousState = { items: { cursor: "cursor_from_previous_run" } };

    try {
      const result = await runTestConnector({
        collectionMode: "incremental",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: false,
        rsUrl: `http://localhost:${rsPort}`,
        scope: { streams: [{ name: "items" }] },
        state: previousState,
      });

      assert.equal(result.status, "succeeded");
      const captured = JSON.parse(readFileSync(capturePath, "utf8"));
      assert.equal(captured.type, "START");
      assert.equal(captured.collection_mode, "incremental");
      assert.equal(captured.state, null);
      assert.ok(!("config" in captured), "legacy START.config should be absent");
    } finally {
      cleanup();
      rmSync(tmpDir, { force: true, recursive: true });
      await closeServer(server);
    }
  });

  await t.test(
    "runtime rejects explicitly empty START.scope instead of broadening to all manifest streams",
    async () => {
      const { connectorPath, cleanup } = createTestConnector([
        { records_emitted: 0, status: "succeeded", type: "DONE" },
      ]);

      try {
        await assert.rejects(
          () =>
            runTestConnector({
              collectionMode: "full_refresh",
              connectorId: "test",
              connectorPath,
              manifest: MINIMAL_MANIFEST,
              onInteraction: async () => ({}),
              ownerToken: "test",
              persistState: true,
              rsUrl: "http://localhost:9999",
              scope: { streams: [] },
              state: null,
            }),
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          /START\.scope must include a non-empty streams array/
        );
      } finally {
        cleanup();
      }
    }
  );

  await t.test("runtime rejects wildcard stream names in explicit START.scope", async () => {
    const { connectorPath, cleanup } = createTestConnector([{ records_emitted: 0, status: "succeeded", type: "DONE" }]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId: "test",
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken: "test",
            persistState: true,
            rsUrl: "http://localhost:9999",
            scope: {
              streams: [{ name: "*" }],
            },
            state: null,
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /START\.scope must not include wildcard stream names/
      );
    } finally {
      cleanup();
    }
  });

  await t.test("runtime rejects explicit START.scope streams that do not exist in the manifest", async () => {
    const { connectorPath, cleanup } = createTestConnector([{ records_emitted: 0, status: "succeeded", type: "DONE" }]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId: "test",
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken: "test",
            persistState: true,
            rsUrl: "http://localhost:9999",
            scope: {
              streams: [{ name: "missing_stream" }],
            },
            state: null,
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /START\.scope stream 'missing_stream' does not exist in the manifest/
      );
    } finally {
      cleanup();
    }
  });

  await t.test("runtime rejects invalid START.collection_mode values instead of passing them through", async () => {
    const { connectorPath, cleanup } = createTestConnector([{ records_emitted: 0, status: "succeeded", type: "DONE" }]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            // @ts-expect-error 'delta_sync' is not a RuntimeCollectionMode member — the
            // point of this test is proving the runtime rejects it at runtime even
            // though callers are JS and not compile-time checked.
            collectionMode: "delta_sync",
            connectorId: "test",
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken: "test",
            persistState: true,
            rsUrl: "http://localhost:9999",
            scope: { streams: [{ name: "items" }] },
            state: null,
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /START\.collection_mode must be 'full_refresh' or 'incremental'/
      );
    } finally {
      cleanup();
    }
  });

  await t.test("runtime rejects invalid START.state shapes instead of passing them through", async () => {
    const { connectorPath, cleanup } = createTestConnector([{ records_emitted: 0, status: "succeeded", type: "DONE" }]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            collectionMode: "incremental",
            connectorId: "test",
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken: "test",
            persistState: true,
            rsUrl: "http://localhost:9999",
            scope: { streams: [{ name: "items" }] },
            // @ts-expect-error a bare array is not a valid RuntimeRunConnectorOptions.state
            // — the point of this test is proving the runtime rejects it at runtime even
            // though callers are JS and not compile-time checked.
            state: ["not", "a", "state", "object"],
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /START\.state must be an object or null/
      );
    } finally {
      cleanup();
    }
  });

  await t.test("runtime rejects scalar START.state stream cursors instead of passing them through", async () => {
    const { connectorPath, cleanup } = createTestConnector([{ records_emitted: 0, status: "succeeded", type: "DONE" }]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            collectionMode: "incremental",
            connectorId: "test",
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken: "test",
            persistState: true,
            rsUrl: "http://localhost:9999",
            scope: { streams: [{ name: "items" }] },
            state: { items: "scalar_cursor" },
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /START\.state stream 'items' must be an object or null/
      );
    } finally {
      cleanup();
    }
  });

  await t.test(
    "runtime rejects malformed START.scope resources selectors instead of passing them through",
    async () => {
      const { connectorPath, cleanup } = createTestConnector([
        { records_emitted: 0, status: "succeeded", type: "DONE" },
      ]);

      try {
        await assert.rejects(
          () =>
            runTestConnector({
              collectionMode: "incremental",
              connectorId: "test",
              connectorPath,
              manifest: MINIMAL_MANIFEST,
              onInteraction: async () => ({}),
              ownerToken: "test",
              persistState: true,
              rsUrl: "http://localhost:9999",
              scope: {
                streams: [{ name: "items", resources: [123] }],
              },
              state: null,
            }),
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          /START\.scope stream 'items' resources must be an array of strings/
        );
      } finally {
        cleanup();
      }
    }
  );

  await t.test("runtime rejects malformed START.scope fields selectors instead of passing them through", async () => {
    const { connectorPath, cleanup } = createTestConnector([{ records_emitted: 0, status: "succeeded", type: "DONE" }]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            collectionMode: "incremental",
            connectorId: "test",
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken: "test",
            persistState: true,
            rsUrl: "http://localhost:9999",
            scope: {
              streams: [{ fields: ["id", ""], name: "items" }],
            },
            state: null,
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /START\.scope stream 'items' fields must be an array of non-empty field names/
      );
    } finally {
      cleanup();
    }
  });

  await t.test(
    "runtime rejects malformed START.scope time_range selectors instead of passing them through",
    async () => {
      const { connectorPath, cleanup } = createTestConnector([
        { records_emitted: 0, status: "succeeded", type: "DONE" },
      ]);

      try {
        await assert.rejects(
          () =>
            runTestConnector({
              collectionMode: "incremental",
              connectorId: "test",
              connectorPath,
              manifest: MINIMAL_MANIFEST,
              onInteraction: async () => ({}),
              ownerToken: "test",
              persistState: true,
              rsUrl: "http://localhost:9999",
              scope: {
                streams: [{ name: "items", time_range: { since: "" } }],
              },
              state: null,
            }),
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          /START\.scope stream 'items' time_range bounds must be non-empty parseable date strings/
        );
      } finally {
        cleanup();
      }
    }
  );

  await t.test("runtime rejects explicit START.scope time_range on a stream without a consent_time_field", async () => {
    const { connectorPath, cleanup } = createTestConnector([{ records_emitted: 0, status: "succeeded", type: "DONE" }]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId: "test",
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken: "test",
            persistState: true,
            rsUrl: "http://localhost:9999",
            scope: {
              streams: [{ name: "items", time_range: { since: "2026-09-05T00:00:00Z" } }],
            },
            state: null,
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /START\.scope stream 'items' has no consent_time_field, so it must not include time_range/
      );
    } finally {
      cleanup();
    }
  });

  await t.test("runtime rejects unresolved START.scope view selectors instead of passing them through", async () => {
    const { connectorPath, cleanup } = createTestConnector([{ records_emitted: 0, status: "succeeded", type: "DONE" }]);

    try {
      await assert.rejects(
        () =>
          runTestConnector({
            collectionMode: "incremental",
            connectorId: "test",
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken: "test",
            persistState: true,
            rsUrl: "http://localhost:9999",
            scope: {
              streams: [{ name: "items", view: "summary" }],
            },
            state: null,
          }),
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        /START\.scope stream 'items' must not include unresolved view names/
      );
    } finally {
      cleanup();
    }
  });

  await t.test(
    "runtime rejects issuance-time START.scope necessity values instead of passing them through",
    async () => {
      const { connectorPath, cleanup } = createTestConnector([
        { records_emitted: 0, status: "succeeded", type: "DONE" },
      ]);

      try {
        await assert.rejects(
          () =>
            runTestConnector({
              collectionMode: "incremental",
              connectorId: "test",
              connectorPath,
              manifest: MINIMAL_MANIFEST,
              onInteraction: async () => ({}),
              ownerToken: "test",
              persistState: true,
              rsUrl: "http://localhost:9999",
              scope: {
                streams: [{ name: "items", necessity: "required" }],
              },
              state: null,
            }),
          // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
          /START\.scope stream 'items' must not include issuance-time necessity values/
        );
      } finally {
        cleanup();
      }
    }
  );

  await t.test(
    "runtime normalizes START.scope fields to include schema-required, primary_key, and time_range fields",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const manifest = {
        ...MINIMAL_MANIFEST,
        connector_id: "test-start-field-normalization",
        streams: [
          {
            consent_time_field: "source_updated_at",
            name: "items",
            primary_key: ["id"],
            schema: {
              properties: {
                id: { type: "string" },
                source_updated_at: { format: "date-time", type: "string" },
                value: { type: "string" },
              },
              required: ["value"],
              type: "object",
            },
            semantics: "append_only",
          },
        ],
      };
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-start-field-normalization-"));
      const capturePath = join(tmpDir, "start.json");
      const { connectorPath, cleanup } = createStartCaptureConnector(capturePath);

      try {
        const result = await runTestConnector({
          collectionMode: "incremental",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          scope: {
            streams: [
              {
                fields: ["value"],
                name: "items",
                time_range: { since: "2026-01-01T00:00:00Z" },
              },
            ],
          },
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const captured = JSON.parse(readFileSync(capturePath, "utf8"));
        assert.deepEqual(captured.scope, {
          streams: [
            {
              fields: ["value", "id", "source_updated_at"],
              name: "items",
              time_range: { since: "2026-01-01T00:00:00Z" },
            },
          ],
        });
      } finally {
        cleanup();
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  await t.test(
    "an ordinary hosted run (no providedScope) folds the connection's declared collection_scope.since into every default stream's time_range",
    async () => {
      const server = await startOwnedServer({
        asPort: 0,
        dbPath: ":memory:",
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: 0,
      });
      const { asPort, rsPort } = server;
      const manifest = {
        ...MINIMAL_MANIFEST,
        connector_id: "test-hosted-declared-scope",
        streams: [
          {
            consent_time_field: "source_updated_at",
            name: "items",
            primary_key: ["id"],
            schema: {
              properties: {
                id: { type: "string" },
                source_updated_at: { format: "date-time", type: "string" },
                value: { type: "string" },
              },
              required: ["value"],
              type: "object",
            },
            semantics: "append_only",
          },
        ],
      };
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-hosted-declared-scope-"));
      const capturePath = join(tmpDir, "start.json");
      const { connectorPath, cleanup } = createStartCaptureConnector(capturePath);
      const declaredSince = "2026-08-01T00:00:00.000Z";
      const storedScope = buildStoredCollectionScope({ since: declaredSince }, "2026-08-01T00:00:00.000Z");

      try {
        // No `scope` option: this is the ordinary owner-agent `runNow` path
        // (`server/routes/owner-connection-run.ts` never builds a
        // `providedScope`). The connection's own durably-declared boundary
        // (as written by `PUT /v1/owner/connections/:id/collection-scope`,
        // persisted under the reserved `$collection_scope` state key) must
        // still reach the connector.
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: { [COLLECTION_SCOPE_STATE_KEY]: storedScope },
        });

        assert.equal(result.status, "succeeded");
        const captured = JSON.parse(readFileSync(capturePath, "utf8"));
        assert.deepEqual(captured.scope, {
          streams: [{ name: "items", time_range: { since: declaredSince } }],
        });
      } finally {
        cleanup();
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  await t.test(
    "a declared collection_scope.since is folded ONLY into manifest streams with a non-empty consent_time_field — non-temporal streams stay unscoped",
    async () => {
      const server = await startOwnedServer({
        asPort: 0,
        dbPath: ":memory:",
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: 0,
      });
      const { asPort, rsPort } = server;
      const manifest = {
        ...MINIMAL_MANIFEST,
        connector_id: "test-hosted-mixed-temporal-scope",
        streams: [
          {
            consent_time_field: "source_updated_at",
            name: "temporal_items",
            primary_key: ["id"],
            schema: {
              properties: {
                id: { type: "string" },
                source_updated_at: { format: "date-time", type: "string" },
                value: { type: "string" },
              },
              required: ["value"],
              type: "object",
            },
            semantics: "append_only",
          },
          {
            // No consent_time_field: this stream has no manifest-declared
            // notion of "when" a row happened, so a since bound must not be
            // asserted against it.
            name: "non_temporal_items",
            primary_key: ["id"],
            schema: {
              properties: { id: { type: "string" }, value: { type: "string" } },
              required: ["value"],
              type: "object",
            },
            semantics: "append_only",
          },
        ],
      };
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-hosted-mixed-temporal-scope-"));
      const capturePath = join(tmpDir, "start.json");
      const { connectorPath, cleanup } = createStartCaptureConnector(capturePath);
      const declaredSince = "2026-08-01T00:00:00.000Z";
      const storedScope = buildStoredCollectionScope({ since: declaredSince }, "2026-08-01T00:00:00.000Z");

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: { [COLLECTION_SCOPE_STATE_KEY]: storedScope },
        });

        assert.equal(result.status, "succeeded");
        const captured = JSON.parse(readFileSync(capturePath, "utf8"));
        assert.deepEqual(captured.scope, {
          streams: [{ name: "temporal_items", time_range: { since: declaredSince } }, { name: "non_temporal_items" }],
        });
      } finally {
        cleanup();
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  await t.test(
    "a declared collection_scope.since reaches each temporal stream in its consent field's format (Collection Profile 5.1)",
    async () => {
      const server = await startOwnedServer({
        asPort: 0,
        dbPath: ":memory:",
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: 0,
      });
      const { asPort, rsPort } = server;
      const temporalStream = (name: string, field: Record<string, unknown>) => ({
        consent_time_field: "occurred",
        name,
        primary_key: ["id"],
        schema: {
          properties: { id: { type: "string" }, occurred: field, value: { type: "string" } },
          required: ["value"],
          type: "object",
        },
        semantics: "append_only",
      });
      const manifest = {
        ...MINIMAL_MANIFEST,
        connector_id: "test-hosted-owner-window-by-format",
        streams: [
          temporalStream("dated", { format: "date", type: "string" }),
          temporalStream("nullable_dated", { format: "date", type: ["string", "null"] }),
          temporalStream("instants", { format: "date-time", type: "string" }),
          temporalStream("epoch_seconds", { type: "integer" }),
          temporalStream("formatless", { type: "string" }),
        ],
      };
      // A source offered now may not name a time field without a date format; one kept from an earlier release may.
      const offered = {
        ...manifest,
        streams: manifest.streams.map(({ consent_time_field, ...stream }) =>
          ["epoch_seconds", "formatless"].includes(stream.name) ? stream : { ...stream, consent_time_field }
        ),
      };
      const { ownerToken, connectorId } = await setupConnector(server, asPort, offered);
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-hosted-owner-window-by-format-"));
      const capturePath = join(tmpDir, "start.json");
      const { connectorPath, cleanup } = createStartCaptureConnector(capturePath);
      // "Since 5 Sep" for an owner in UTC-4.
      const declaredSince = "2026-09-05T00:00:00-04:00";
      const storedScope = buildStoredCollectionScope({ since: declaredSince }, "2026-09-06T00:00:00.000Z");

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: { [COLLECTION_SCOPE_STATE_KEY]: storedScope },
        });

        assert.equal(result.status, "succeeded");
        const captured = JSON.parse(readFileSync(capturePath, "utf8"));
        assert.deepEqual(captured.scope, {
          streams: [
            // A date field gets a full-date, the owner's calendar day.
            { name: "dated", time_range: { since: "2026-09-05" } },
            { name: "nullable_dated", time_range: { since: "2026-09-05" } },
            // A date-time field gets the owner's instant unchanged.
            { name: "instants", time_range: { since: declaredSince } },
            // A field with no date or date-time format cannot take a bound.
            { name: "epoch_seconds" },
            { name: "formatless" },
          ],
        });
      } finally {
        cleanup();
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  await t.test(
    "a stored legacy collection_scope.since with no offset still runs, read at its earliest instant (+14:00)",
    async () => {
      const server = await startOwnedServer({
        asPort: 0,
        dbPath: ":memory:",
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: 0,
      });
      const { asPort, rsPort } = server;
      const temporalStream = (name: string, format: string) => ({
        consent_time_field: "occurred",
        name,
        primary_key: ["id"],
        schema: {
          properties: { id: { type: "string" }, occurred: { format, type: "string" }, value: { type: "string" } },
          required: ["value"],
          type: "object",
        },
        semantics: "append_only",
      });
      const manifest = {
        ...MINIMAL_MANIFEST,
        connector_id: "test-hosted-legacy-offsetless-scope",
        streams: [temporalStream("dated", "date"), temporalStream("instants", "date-time")],
      };
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-hosted-legacy-offsetless-scope-"));
      const capturePath = join(tmpDir, "start.json");
      const { connectorPath, cleanup } = createStartCaptureConnector(capturePath);
      // Written raw, as the route stored it before it required an offset;
      // buildStoredCollectionScope would canonicalize it.
      const legacyStoredScope = {
        declared_at: "2026-09-01T00:00:00.000Z",
        fingerprint: "since=2026-09-05T08:30:00",
        scope: { since: "2026-09-05T08:30:00" },
      };

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: { [COLLECTION_SCOPE_STATE_KEY]: legacyStoredScope },
        });

        assert.equal(result.status, "succeeded");
        const captured = JSON.parse(readFileSync(capturePath, "utf8"));
        assert.deepEqual(captured.scope, {
          streams: [
            { name: "dated", time_range: { since: "2026-09-05" } },
            { name: "instants", time_range: { since: "2026-09-05T08:30:00+14:00" } },
          ],
        });
      } finally {
        cleanup();
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  await t.test(
    "an ordinary hosted run with no declared collection_scope omits time_range entirely (unscoped, unchanged default behavior)",
    async () => {
      const server = await startOwnedServer({
        asPort: 0,
        dbPath: ":memory:",
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: 0,
      });
      const { asPort, rsPort } = server;
      const manifest = {
        ...MINIMAL_MANIFEST,
        connector_id: "test-hosted-no-declared-scope",
        streams: [
          {
            consent_time_field: "source_updated_at",
            name: "items",
            primary_key: ["id"],
            schema: {
              properties: {
                id: { type: "string" },
                source_updated_at: { format: "date-time", type: "string" },
                value: { type: "string" },
              },
              required: ["value"],
              type: "object",
            },
            semantics: "append_only",
          },
        ],
      };
      const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
      const tmpDir = mkdtempSync(join(tmpdir(), "pdpp-hosted-no-declared-scope-"));
      const capturePath = join(tmpDir, "start.json");
      const { connectorPath, cleanup } = createStartCaptureConnector(capturePath);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "succeeded");
        const captured = JSON.parse(readFileSync(capturePath, "utf8"));
        assert.deepEqual(captured.scope, { streams: [{ name: "items" }] });
      } finally {
        cleanup();
        rmSync(tmpDir, { force: true, recursive: true });
        await closeServer(server);
      }
    }
  );

  await t.test("connectors can branch on START.collection_mode", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);
    const { connectorPath, cleanup } = createCollectionModeBranchConnector();

    try {
      const incrementalResult = await runTestConnector({
        collectionMode: "incremental",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: { items: { cursor: "cursor_from_previous_run" } },
      });

      const refreshResult = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(incrementalResult.status, "succeeded");
      assert.equal(refreshResult.status, "succeeded");

      const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
      const records = bodyRecords;
      const incrementalRecord = records.find((record) => record.data?.id === "mode_incremental");
      const refreshRecord = records.find((record) => record.data?.id === "mode_full_refresh");

      assert.equal(incrementalRecord?.data?.value, "incremental");
      assert.equal(refreshRecord?.data?.value, "full_refresh");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  await t.test("connectors can branch on START.scope resources and time_range selectors", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const manifest = {
      ...MINIMAL_MANIFEST,
      connector_id: "test-scope-branch",
      streams: [
        {
          consent_time_field: "source_updated_at",
          name: "items",
          primary_key: ["id"],
          schema: {
            properties: {
              id: { type: "string" },
              since: { type: "string" },
              source_updated_at: { format: "date-time", type: "string" },
              value: { type: "string" },
            },
            required: ["id"],
            type: "object",
          },
          semantics: "append_only",
        },
      ],
    };
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const { connectorPath, cleanup } = createScopeBranchConnector();

    try {
      const result = await runTestConnector({
        collectionMode: "incremental",
        connectorId,
        connectorPath,
        manifest,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        scope: {
          streams: [
            {
              name: "items",
              resources: ["item_1", "item_2"],
              time_range: { since: "2026-01-01T00:00:00Z" },
            },
          ],
        },
        state: null,
      });

      assert.equal(result.status, "succeeded");

      const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
      const records = bodyRecords;
      const scopedRecord = records.find((record) => record.data?.id === "item_1");

      assert.equal(scopedRecord?.data?.value, "item_1,item_2");
      assert.equal(scopedRecord?.data?.since, "2026-01-01T00:00:00Z");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  await t.test("connectors can branch on normalized START.scope fields selectors", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const manifest = {
      ...MINIMAL_MANIFEST,
      connector_id: "test-scope-fields-branch",
      streams: [
        {
          consent_time_field: "source_updated_at",
          name: "items",
          primary_key: ["id"],
          schema: {
            properties: {
              id: { type: "string" },
              must_have: { type: "string" },
              source_updated_at: { format: "date-time", type: "string" },
              value: { type: "string" },
            },
            required: ["id", "must_have"],
            type: "object",
          },
          semantics: "append_only",
        },
      ],
    };
    const { ownerToken, connectorId } = await setupConnector(server, asPort, manifest);
    const { connectorPath, cleanup } = createScopeFieldsBranchConnector();

    try {
      const result = await runTestConnector({
        collectionMode: "incremental",
        connectorId,
        connectorPath,
        manifest,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        scope: {
          streams: [
            {
              fields: ["value"],
              name: "items",
              time_range: { since: "2026-01-01T00:00:00Z" },
            },
          ],
        },
        state: null,
      });

      assert.equal(result.status, "succeeded");

      const recordsResp = await fetch(
        `http://localhost:${rsPort}/v1/streams/items/records?connector_id=${encodeURIComponent(connectorId)}&limit=10`,
        {
          headers: { Authorization: `Bearer ${ownerToken}` },
        }
      );
      assert.equal(recordsResp.status, 200);
      const recordsBody = (await recordsResp.json()) as RsRecordsPage;
      const recordsPage = recordsBody.data || recordsBody.records || [];
      const record = recordsPage.find((candidate) => candidate.data?.id === "normalized_fields");

      assert.ok(
        record,
        "the connector should observe normalized START.scope.fields and branch onto the normalized path"
      );
      assert.equal(record.data.must_have, "present");
      assert.ok(typeof record.data.value === "string", "expected record.data.value to be a string");
      assert.deepEqual(
        record.data.value.split(","),
        ["value", "id", "must_have", "source_updated_at"],
        "START.scope.fields should include requested, primary-key, required, and time-range validation fields before delivery"
      );
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  await t.test("runtime ingests RECORD messages to the RS", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "item_1", value: "hello" },
        emitted_at: new Date().toISOString(),
        key: "item_1",
        stream: "items",
        type: "RECORD",
      },
      {
        data: { id: "item_2", value: "world" },
        emitted_at: new Date().toISOString(),
        key: "item_2",
        stream: "items",
        type: "RECORD",
      },
      { records_emitted: 2, status: "succeeded", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "succeeded");
      assert.equal(result.records_emitted, 2);
      assert.equal(checkpointSummaryOf(result).mode, "checkpointed_streaming");
      assert.equal(checkpointSummaryOf(result).commit_status, "committed");
      assert.equal(checkpointSummaryOf(result).records_flushed, 2);
      assert.equal(checkpointSummaryOf(result).buffered_records_dropped, 0);
      assert.equal(checkpointSummaryOf(result).state_streams_staged, 0);
      assert.equal(checkpointSummaryOf(result).state_streams_committed, 0);

      // Verify records are in the RS (owner queries need connector_id)
      const bodyRecords = await fetchRecords(rsPort, connectorId, ownerToken);
      assert.ok(bodyRecords.length >= 2, "RS should have at least 2 records");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });

  // ── 2. STATE gating on DONE ──

  await t.test("STATE is only committed when DONE status is succeeded", async () => {
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort);

    // Connector emits STATE but then DONE with failed status
    const { connectorPath, cleanup } = createTestConnector([
      {
        data: { id: "item_1", value: "test" },
        emitted_at: new Date().toISOString(),
        key: "item_1",
        stream: "items",
        type: "RECORD",
      },
      { cursor: { cursor: "cursor_should_not_persist" }, stream: "items", type: "STATE" },
      { records_emitted: 1, status: "failed", type: "DONE" },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "failed");
      assert.equal(checkpointSummaryOf(result).mode, "checkpointed_streaming");
      assert.equal(checkpointSummaryOf(result).commit_status, "not_committed");
      assert.equal(checkpointSummaryOf(result).records_flushed, 1);
      assert.equal(checkpointSummaryOf(result).buffered_records_dropped, 0);
      assert.equal(checkpointSummaryOf(result).state_streams_staged, 1);
      assert.equal(checkpointSummaryOf(result).state_streams_committed, 0);

      // STATE should NOT have been committed
      const state = await loadSyncState(connectorId, ownerToken, { rsUrl: `http://localhost:${rsPort}` });
      assert.ok(
        !state?.items || asRecord(state.items).cursor !== "cursor_should_not_persist",
        "STATE should not be persisted when DONE status is failed"
      );

      const asUrl = `http://localhost:${asPort}`;
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const runTypes = (runTimeline.data || []).map((event) => event.event_type);
      assert.ok(runTypes.includes("run.failed"));
      assert.ok(runTypes.includes("run.state_staged"));
      assert.ok(!runTypes.includes("run.state_advanced"));

      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "expected a failedEvent timeline event to be present");
      assert.equal(failedEvent.data.reason, "connector_reported_failed");
      assert.equal(failedEvent.data.records_flushed, 1);
      assert.equal(failedEvent.data.buffered_records_dropped, 0);
      assert.equal(failedEvent.data.state_streams_staged, 1);
      assert.equal(failedEvent.data.state_streams_committed, 0);
      assert.equal(failedEvent.data.checkpoint_commit_status, "not_committed");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });
});
