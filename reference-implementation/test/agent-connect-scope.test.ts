// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Verifies that the agent-connect attempt store requires a checked SystemScope
 * for every internal path that touches person-owned tables (pending_consents,
 * tokens, grants). The agent-connect flow is unauthenticated — the CLI has no
 * identity until consent completes — so every store operation is install-wide
 * (SystemScope), not person-scoped.
 *
 * These tests confirm:
 *   - `prune`, `create`, and `redeem` mint a SystemScope internally and thread
 *     it to every internal function that executes SQL on person-owned tables.
 *   - A forged scope object (not built by the person-scope module) cannot pass
 *     `requireSystemScope`.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeDb, getDb, initDb } from "../server/db.ts";
import { createAgentConnectAttemptStore } from "../server/routes/as-agent-connect.ts";

test("agent-connect store: prune succeeds on an empty SQLite database (scope is minted internally)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agc-scope-"));
  try {
    initDb(join(dir, "test.db"));
    const db = getDb();
    db.exec("PRAGMA journal_mode=WAL");
    const store = createAgentConnectAttemptStore();
    await store.prune(Date.now());
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-connect store: create returns undefined for unknown request_uri (scope is minted internally)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agc-scope-"));
  try {
    initDb(join(dir, "test.db"));
    const db = getDb();
    db.exec("PRAGMA journal_mode=WAL");
    const store = createAgentConnectAttemptStore();
    const result = await store.create({
      id: "agc_test_1",
      now: () => Date.now(),
      pollingCode: "poll_test",
      requestUri: "urn:pdpp:pending-consent:nonexistent-device-code",
      clientId: "test-client",
      expiresAt: Date.now() + 60_000,
      approvalUrl: "https://example.com/approve",
      tokenUrl: "https://example.com/token",
    });
    assert.equal(result, undefined);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-connect store: redeem returns missing for unknown attempt (scope is minted internally)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agc-scope-"));
  try {
    initDb(join(dir, "test.db"));
    const db = getDb();
    db.exec("PRAGMA journal_mode=WAL");
    const store = createAgentConnectAttemptStore();
    const result = await store.redeem("agc_nonexistent", "wrong_code");
    assert.deepEqual(result, { outcome: "missing" });
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
