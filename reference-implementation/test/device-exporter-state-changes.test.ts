// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// `PUT .../state` with `changes`: the state saved as what changed in it, in parts, on both stores.

import assert from "node:assert/strict";
import test from "node:test";
import { buildStoredCollectionScope, COLLECTION_SCOPE_STATE_KEY } from "../server/local-collection-scope.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { putSyncState } from "../server/records.ts";
import {
  type Answer,
  BACKENDS,
  type Backend,
  type Device,
  pairDevice,
  request,
  skipUnless,
  storedRows,
  streamsOf,
  withStateServer,
} from "./helpers/state-changes-server.ts";

type Operation = { op: string; path: string; value?: unknown };

const START = { sessions: { file_cursors: { "/a": { offset: 1 }, "/b": { offset: 2 } }, total: 2 } };
const PARTS: Operation[][] = [
  [{ op: "replace", path: "/sessions/file_cursors/~1a", value: { offset: 10 } }],
  [{ op: "remove", path: "/sessions/file_cursors/~1b" }],
  [
    { op: "add", path: "/sessions/file_cursors/~1c", value: { offset: 3 } },
    { op: "replace", path: "/sessions/total", value: 2 },
  ],
];
const AFTER = { sessions: { file_cursors: { "/a": { offset: 10 }, "/c": { offset: 3 } }, total: 2 } };

async function read(device: Device) {
  const answer = await request(device.stateUrl, "GET", device.headers);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return {
    body: answer.body,
    streams: streamsOf(answer.body.state),
    version: String(answer.body.state_version),
  };
}

function put(device: Device, body: unknown): Promise<Answer> {
  return request(device.stateUrl, "PUT", device.headers, body);
}

function putPart(device: Device, id: string, base: string, part: number, operations: Operation[][]) {
  return put(device, {
    changes: { base_version: base, id, operations: operations[part - 1], part, parts: operations.length },
  });
}

async function saved(device: Device): Promise<string> {
  const answer = await put(device, { state: START });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return (await read(device)).version;
}

function applied(answer: Answer): unknown {
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.applied;
}

const changeRows = async (backend: Backend, device: Device) =>
  (await storedRows(backend, device.connectorInstanceId)).filter((name) => name.startsWith("$changes/"));

for (const backend of BACKENDS) {
  test(`state changes on ${backend}`, { skip: skipUnless(backend) }, async (t) => {
    await withStateServer(backend, async (asUrl) => {
      await t.test("three parts apply together, with the last one", async () => {
        const device = await pairDevice(asUrl, "three-parts");
        const empty = await read(device);
        assert.ok((empty.body.protocol_capabilities as string[]).includes("STATE_CHANGES"));
        const base = await saved(device);
        assert.notEqual(base, empty.version);

        const first = await putPart(device, "c1", base, 1, PARTS);
        assert.equal(applied(first), false);
        assert.equal(first.body.state_version, base);
        assert.equal("state" in first.body, false);
        assert.equal(applied(await putPart(device, "c1", base, 2, PARTS)), false);
        const waiting = await read(device);
        assert.deepEqual(waiting.streams, START);
        assert.equal(waiting.version, base);
        assert.deepEqual(
          Object.keys(waiting.body.state as object).filter((name) => name.startsWith("$changes") || name === "$last_changes"),
          []
        );
        assert.deepEqual(await changeRows(backend, device), ["$changes/1", "$changes/2"]);

        const last = await putPart(device, "c1", base, 3, PARTS);
        assert.equal(applied(last), true);
        const done = await read(device);
        assert.deepEqual(done.streams, AFTER);
        assert.equal(done.version, last.body.state_version);
        assert.equal(done.body.updated_at, last.body.updated_at);
        assert.equal("$last_changes" in (done.body.state as object), false);
        assert.deepEqual(await changeRows(backend, device), []);
      });

      await t.test("a sender that stopped after part 2 sends all again, and a lost answer is no fault", async () => {
        const device = await pairDevice(asUrl, "resend");
        const base = await saved(device);
        await putPart(device, "c2", base, 1, PARTS);
        await putPart(device, "c2", base, 2, PARTS);
        assert.equal(applied(await putPart(device, "c2", base, 1, PARTS)), false);
        assert.equal(applied(await putPart(device, "c2", base, 2, PARTS)), false);
        assert.equal(applied(await putPart(device, "c2", base, 3, PARTS)), true);
        const done = await read(device);
        assert.deepEqual(done.streams, AFTER);
        for (const part of [3, 1]) {
          const again = await putPart(device, "c2", base, part, PARTS);
          assert.equal(applied(again), true);
          assert.equal(again.body.state_version, done.version);
        }
        assert.deepEqual((await read(device)).streams, AFTER);
        assert.deepEqual(await changeRows(backend, device), []);
      });

      await t.test("a start date moved back during the first read refuses the change, also when it is sent again", async () => {
        const device = await pairDevice(asUrl, "moved-date");
        const target = { connector_id: "codex", connector_instance_id: device.connectorInstanceId };
        const moveTo = (since: string, at: string) =>
          putSyncState(target, { [COLLECTION_SCOPE_STATE_KEY]: buildStoredCollectionScope({ since }, at) }, { person: personScopeFromCheckedSubject("owner_local", "owner_session") });
        await moveTo("2026-06-01", "2026-12-01T00:00:00.000Z");
        const first = [[{ op: "add" as const, path: "/sessions", value: { offset: 1 } }]];
        const june = await read(device);
        assert.deepEqual(june.streams, {});
        await moveTo("2020-01-01", "2026-12-02T00:00:00.000Z");
        assert.equal((await putPart(device, "early", june.version, 1, first)).status, 409);
        assert.deepEqual((await read(device)).streams, {});

        const next = await read(device);
        assert.equal(applied(await putPart(device, "saved", next.version, 1, first)), true);
        await moveTo("2019-01-01", "2026-12-03T00:00:00.000Z");
        assert.deepEqual((await read(device)).streams, {}, "an earlier start date takes the positions away");
        assert.equal((await putPart(device, "saved", next.version, 1, first)).status, 409);
        assert.deepEqual((await read(device)).streams, {});
      });

      await t.test("parts arrive in any order", async () => {
        const device = await pairDevice(asUrl, "any-order");
        const base = await saved(device);
        await putPart(device, "c3", base, 3, PARTS);
        await putPart(device, "c3", base, 1, PARTS);
        assert.equal(applied(await putPart(device, "c3", base, 2, PARTS)), true);
        assert.deepEqual((await read(device)).streams, AFTER);
      });

      await t.test("a new change removes the half one before it", async () => {
        const device = await pairDevice(asUrl, "new-id");
        const base = await saved(device);
        await putPart(device, "old", base, 1, PARTS);
        await putPart(device, "old", base, 2, PARTS);
        assert.equal(applied(await putPart(device, "new", base, 3, PARTS)), false);
        assert.deepEqual(await changeRows(backend, device), ["$changes/3"]);
        const one = await put(device, {
          changes: { base_version: base, id: "single", operations: PARTS[0], part: 1, parts: 1 },
        });
        assert.equal(applied(one), true);
        assert.deepEqual(await changeRows(backend, device), []);
      });

      await t.test("a state that changed in between wins", async () => {
        const device = await pairDevice(asUrl, "changed");
        const base = await saved(device);
        await putPart(device, "c4", base, 1, PARTS);
        await putPart(device, "c4", base, 2, PARTS);
        assert.equal((await put(device, { state: { sessions: { total: 0 } } })).status, 200);
        const refused = await putPart(device, "c4", base, 3, PARTS);
        assert.equal(refused.status, 409, JSON.stringify(refused.body));
        assert.equal((refused.body.error as { code: string }).code, "state_changed");
        assert.deepEqual((await read(device)).streams, { sessions: { total: 0 } });
        assert.deepEqual(await changeRows(backend, device), []);
      });

      await t.test("what cannot apply is refused and nothing is stored", async () => {
        const device = await pairDevice(asUrl, "refused");
        const base = await saved(device);
        const operations: Operation[] = [
          { op: "move", path: "/sessions/total", value: 1 },
          { op: "add", path: "/$collection_scope", value: {} },
          { op: "add", path: "/sessions/__proto__", value: {} },
          { op: "add", path: "/sessions/file_cursors/constructor", value: {} },
          { op: "add", path: "/prototype", value: {} },
          { op: "add", path: "/sessions/missing/key", value: 1 },
          { op: "replace", path: "/sessions/absent", value: 1 },
          { op: "remove", path: "/sessions/absent" },
          { op: "add", path: "/sessions/a/b/c", value: 1 },
          { op: "add", path: "/sessions/bad~2", value: 1 },
          { op: "add", path: "sessions", value: 1 },
          { op: "add", path: "/sessions/total" },
        ];
        for (const [index, operation] of operations.entries()) {
          const answer = await put(device, {
            changes: { base_version: base, id: `bad-${index}`, operations: [operation], part: 1, parts: 1 },
          });
          assert.equal(answer.status, 400, `${JSON.stringify(operation)} ${JSON.stringify(answer.body)}`);
        }
        const good = { base_version: base, id: "shape", operations: [], part: 1, parts: 1 };
        for (const body of [
          { changes: { ...good, part: 2 } },
          { changes: { ...good, parts: 0 } },
          { changes: { ...good, id: "" } },
          { changes: { ...good, operations: {} } },
          { changes: good, state: START },
        ]) {
          assert.equal((await put(device, body)).status, 400, JSON.stringify(body));
        }
        // A fault that only the state shows comes with the last part, and takes the stored ones with it.
        const late = [PARTS[0] as Operation[], [{ op: "remove", path: "/sessions/absent" }]];
        await putPart(device, "late", base, 1, late);
        assert.equal((await putPart(device, "late", base, 2, late)).status, 400);
        const after = await read(device);
        assert.deepEqual(after.streams, START);
        assert.equal(after.version, base);
        assert.deepEqual(await changeRows(backend, device), []);
      });

      await t.test("null, arrays, keys with / and ~, a new stream and a removed one", async () => {
        const device = await pairDevice(asUrl, "values");
        const base = await saved(device);
        const answer = await put(device, {
          changes: {
            base_version: base,
            id: "values",
            operations: [
              { op: "add", path: "/sessions/file_cursors/~1x~1~0y", value: null },
              { op: "add", path: "/sessions/file_cursors/list", value: [3, null, { b: 1, a: [] }] },
              { op: "add", path: "/sessions/empty", value: {} },
              { op: "add", path: "/memories~1notes~0", value: { cursor: null } },
              { op: "add", path: "/rules", value: [] },
              { op: "add", path: "/gone", value: { cursor: 1 } },
              { op: "remove", path: "/gone" },
            ],
            part: 1,
            parts: 1,
          },
        });
        assert.equal(applied(answer), true);
        const { streams, version } = await read(device);
        assert.deepEqual(streams, {
          "memories/notes~": { cursor: null },
          rules: [],
          sessions: {
            empty: {},
            file_cursors: { ...START.sessions.file_cursors, "/x/~y": null, list: [3, null, { a: [], b: 1 }] },
            total: 2,
          },
        });
        const removed = await put(device, {
          changes: { base_version: version, id: "remove", operations: [{ op: "remove", path: "/rules" }], part: 1, parts: 1 },
        });
        assert.equal(applied(removed), true);
        assert.equal("rules" in (await read(device)).streams, false);
      });

      await t.test("more parts than the store lists rows, and deleting the source leaves none", async () => {
        const device = await pairDevice(asUrl, "many-parts");
        const base = await saved(device);
        const many = Array.from({ length: 300 }, (_, index) => [
          { op: "add", path: `/sessions/file_cursors/f${index}`, value: index },
        ]);
        for (let part = 1; part < many.length; part += 1) {
          await putPart(device, "many", base, part, many);
        }
        assert.deepEqual((await read(device)).streams, START);
        assert.equal(applied(await putPart(device, "many", base, many.length, many)), true);
        const { streams } = await read(device);
        assert.equal(Object.keys((streams.sessions as { file_cursors: object }).file_cursors).length, 302);

        const next = (await read(device)).version;
        await putPart(device, "left", next, 1, PARTS);
        const gone = await request(`${asUrl}/_ref/connections/${device.connectorInstanceId}`, "DELETE", {});
        assert.ok(gone.status < 300, JSON.stringify(gone.body));
        assert.deepEqual(await storedRows(backend, device.connectorInstanceId), []);
      });
    });
  });
}
