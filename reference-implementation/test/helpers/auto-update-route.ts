// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { assertInstallDigestNotSkipped, SkippedReleaseError } from "../../server/connector-install/index.ts";
import {
  AutoUpdateStateUnreadableError,
  type AutoUpdateStateStore,
  type ConnectorAutoUpdateState,
  isSkippedDigest,
} from "../../server/connector-install/auto-update-state.ts";
import { UPDATE_RULE } from "../../server/connector-install/update-classifier.ts";
import { mountOwnerConnectorInstall } from "../../server/routes/owner-connector-install.ts";

type Payload = {
  data: { connectors: Record<string, {
    blocked: { at: string | null } | null;
    held: { at: string | null; digest: string } | null;
    install_failed: { at: string | null; digest: string; version: string | null } | null;
    may_be_cause: { affects_you: boolean; at: string | null } | null;
    skipped: { at: string | null; digest: string } | null;
    skipped_digests: { at: string | null; digest: string }[];
    updated_at: string | null;
  }> };
  object: string;
};
type Handler = (request: object, response: { json: (value: Payload) => void }) => Promise<void>;

/** Exercise the actual mounted read handler with a disposable test store, without starting a server. */
export async function readAutoUpdateRoute(store: AutoUpdateStateStore): Promise<Payload["data"]["connectors"]> {
  const routes = new Map<string, Handler>();
  const app = {
    get(path: string, ...handlers: unknown[]) {
      routes.set(path, handlers.at(-1) as Handler);
      return this;
    },
    post() { return this; },
  };
  const unused = () => assert.fail("unexpected route dependency");
  const guard = () => undefined;
  mountOwnerConnectorInstall(app, {
    requireAdmin: guard,
    requirePerson: guard,
    requireOwner: guard,
    requireToken: guard,
    callerIsAdmin: async () => true,
    readinessResolver: { resolve: unused, resolveMany: unused },
    handleError: (_res, error) => { throw error; },
    pdppError: unused,
    service: { autoUpdateState: store, catalog: unused, inspectSelected: unused, install: unused, status: unused, uninstall: unused, update: unused },
  });
  const handler = routes.get("/v1/owner/connector-install/auto-update");
  assert.ok(handler);
  const bodies: Payload[] = [];
  await handler({}, { json(value) { bodies.push(value); } });
  assert.equal(bodies.length, 1);
  const body = bodies[0];
  assert.equal(body?.object, "connector_auto_update");
  assert.ok(body?.data.connectors);
  return body.data.connectors;
}

/** Same inert state/HTTP projection matrix on the two real database backends. */
/** A validated skip remains display evidence while an unreadable decision refuses every ordinary swap. */
export async function assertUnreadableDecisionKeepsSkip(store: AutoUpdateStateStore, id: string): Promise<void> {
  const digest = `sha256:${"b".repeat(64)}`;
  const later = `sha256:${"c".repeat(64)}`;
  const bad = "2026-02-30T09:00:00Z";
  const skipped = { at: bad, digest, version: "1.3.0" };
  assert.equal(await store.compareAndWrite(id, 0, { skipped: [skipped] }), true);
  await assert.rejects(assertInstallDigestNotSkipped(store, id, digest), SkippedReleaseError);
  await assertInstallDigestNotSkipped(store, id, later);
  assert.equal(await store.compareAndWrite(id, 1, {
    attempts: { [digest]: { awaitingOldSuccess: false, count: 1, since: bad } },
    skipped: [skipped],
  }), true);
  assert.equal((await store.all())[id], undefined, "reconciliation never receives partial decision state");
  const display = (await store.all("display"))[id];
  assert.deepEqual(display, { skipped: [{ ...skipped, at: null }] });
  await assert.rejects(assertInstallDigestNotSkipped(store, id, digest), AutoUpdateStateUnreadableError);
  await assert.rejects(assertInstallDigestNotSkipped(store, id, later), AutoUpdateStateUnreadableError);
}

export async function assertStoredAutoUpdateTimes(store: AutoUpdateStateStore, prefix: string): Promise<void> {
  const good = "2026-12-05T09:00:00.000Z";
  const earlierOffset = "2026-12-05T09:30:00+02:00";
  const inputs = [
    { name: "impossible", at: "2026-02-30T09:00:00Z", readable: false },
    { name: "wall", at: "2026-12-05T09:00:00", readable: false },
    { name: "instant", at: good, readable: true },
  ];
  const oldDigest = `sha256:${"a".repeat(64)}`;
  const newDigest = `sha256:${"b".repeat(64)}`;
  const previous = {
    activatedAt: good,
    bindings: {},
    configDigest: oldDigest,
    connectorId: prefix,
    digest: oldDigest,
    entrypointPath: "unused-entrypoint",
    entrypointSha256: oldDigest,
    manifest: {},
    manifestPath: "unused-manifest",
    manifestSha256: oldDigest,
    provenancePath: "unused-provenance",
    provenanceSha256: oldDigest,
    registry: "ghcr.io" as const,
    repository: "unused-repository",
    root: "/unused-fixture-root",
    tier: null,
    version: "1",
  };
  const phase = {
    digest: newDigest,
    evidence: { source: { runId: "inert-run", startedAt: good, status: "failed" as const } },
    fromDigest: oldDigest,
    name: "verifying-first-sync" as const,
    previousSucceeded: { source: true },
    since: good,
    updatedAt: good,
    version: "2",
  };
  const intent = {
    fromDigest: oldDigest,
    kind: "auto" as const,
    previousSucceeded: { source: true },
    replaced: previous,
    startedAt: good,
    toDigest: newDigest,
    toVersion: "2",
  };
  const decisions: readonly [string, (at: string) => ConnectorAutoUpdateState][] = [
    ["intent", (at) => ({ intent: { ...intent, startedAt: at } })],
    ["phase", (at) => ({ phase: { ...phase, since: at } })],
    ["retry", (at) => ({ attempts: { [newDigest]: { awaitingOldSuccess: true, count: 1, since: at } } })],
    ["previous", (at) => ({ previous: { ...previous, activatedAt: at } })],
    ["replaced", (at) => ({ intent: { ...intent, replaced: { ...previous, activatedAt: at } } })],
  ];
  await Promise.all(inputs.map(async ({ name, at, readable }) => {
    const id = `${prefix}_display_${name}`;
    const state: ConnectorAutoUpdateState = {
      failedAttempt: { at, digest: newDigest, fromDigest: oldDigest, rule: UPDATE_RULE, version: "2" },
      maybeCause: { at, digest: newDigest },
      phase: { ...phase, evidence: { source: { ...phase.evidence.source, startedAt: at } }, updatedAt: at },
      skipped: [{ at, digest: oldDigest, version: "1" }],
      updatedAt: at,
    };
    assert.equal(await store.compareAndWrite(id, 0, state), true);
    const read = await store.connector(id);
    const expected = readable ? at : null;
    assert.deepEqual(read.failedAttempt, { ...state.failedAttempt, at: expected }, id);
    assert.deepEqual(read.maybeCause, { ...state.maybeCause, at: expected }, id);
    assert.deepEqual(read.phase?.evidence.source, { ...phase.evidence.source, startedAt: expected }, id);
    assert.equal(read.phase?.updatedAt, expected, id);
    assert.equal(read.updatedAt, expected, id);
    assert.equal(isSkippedDigest(read, oldDigest), true, id);
    await Promise.all(decisions.map(async ([field, build]) => {
      const decisionId = `${prefix}_${field}_${name}`;
      assert.equal(await store.compareAndWrite(decisionId, 0, build(at)), true);
      if (readable) assert.deepEqual(await store.connector(decisionId), build(at), decisionId);
      else await assert.rejects(store.connector(decisionId), AutoUpdateStateUnreadableError, decisionId);
    }));
  }));
  const orderId = `${prefix}_order`;
  assert.equal(await store.compareAndWrite(orderId, 0, {
    intent: { ...intent, startedAt: earlierOffset },
    skipped: [{ at: earlierOffset, digest: oldDigest, version: "1" }, { at: good, digest: newDigest, version: "2" }],
  }), true);
  assert.equal((await store.connector(orderId)).intent?.startedAt, earlierOffset, "the stored write-ahead identity keeps its spelling");
  const route = await readAutoUpdateRoute(store);
  for (const { name, at, readable } of inputs) {
    const row = route[`${prefix}_display_${name}`];
    const expected = readable ? at : null;
    assert.deepEqual(row?.install_failed, { at: expected, digest: newDigest, version: "2" }, name);
    assert.deepEqual(row?.may_be_cause, { affects_you: false, at: expected }, name);
    assert.equal(row?.skipped?.at, expected, name);
    assert.equal(row?.skipped?.digest, oldDigest, name);
    assert.deepEqual(row?.skipped_digests, [{ at: expected, cause: "stopped_sync", digest: oldDigest, version: "1" }], name);
    assert.equal(row?.updated_at, expected, name);
    for (const [field] of decisions) {
      assert.equal(Object.hasOwn(route, `${prefix}_${field}_${name}`), readable, `${field}_${name}`);
    }
  }
  assert.equal(route[orderId]?.skipped?.digest, newDigest, "summary orders actual instants, not their spelling");
  assert.deepEqual(route[orderId]?.skipped_digests.map((entry) => entry.digest), [oldDigest, newDigest]);
}
