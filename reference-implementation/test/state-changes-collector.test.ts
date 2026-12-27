// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The collector saving its place to the real server routes as what changed in it. A proxy between them records each
// message and can stand in for a stop, another writer or an older server.

import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { LocalDeviceOutbox, runCollectorConnector } from "@pdpp/collector-runtime";
import {
  BACKENDS,
  type Device,
  pairDevice,
  request,
  skipUnless,
  storedRows,
  streamsOf,
  withStateServer,
} from "./helpers/state-changes-server.ts";

interface History {
  readonly changed?: readonly number[];
  readonly files: number;
  /** Bytes of invented text in each entry. */
  readonly size: number;
  /** A second stream, with a key that no operation path may name. */
  readonly withRules?: boolean;
}

/** The state a connector run saves for an invented history. The fixture connector runs this same function. */
function inventedState({ changed = [], files, size, withRules }: History): Record<string, unknown> {
  const cursors: Record<string, unknown> = {};
  for (let index = 0; index < files; index += 1) {
    cursors[`/home/invented/sessions/${index}.jsonl`] = {
      note: "x".repeat(size),
      offset: changed.includes(index) ? index + 1 : index,
    };
  }
  return {
    sessions: { file_cursors: cursors, total: files },
    ...(withRules ? { rules: { constructor: "a file of this name", seen: changed.length } } : {}),
  };
}

async function connectorFile(): Promise<{ historyPath: string; path: string }> {
  const directory = await mkdtemp(join(tmpdir(), "pdpp-state-changes-connector-"));
  const historyPath = join(directory, "history.json");
  const path = join(directory, "fixture.mjs");
  await writeFile(
    path,
    `import { readFileSync } from "node:fs";
    const inventedState = ${inventedState.toString()};
    process.stdin.once("data", () => {
      const state = inventedState(JSON.parse(readFileSync(${JSON.stringify(historyPath)}, "utf8")));
      for (const [stream, cursor] of Object.entries(state)) {
        process.stdout.write(JSON.stringify({ type: "STATE", stream, cursor }) + "\\n");
      }
      process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0 }) + "\\n", () => process.exit(0));
    });\n`
  );
  return { historyPath, path };
}

interface Sent {
  readonly body: Record<string, unknown> | null;
  readonly bytes: number;
  readonly method: string;
  readonly path: string;
  /** The server's status; 0 when the proxy did not pass the message on. */
  status: number;
}

/** What the proxy does with a message instead of passing it on: cut the connection, or answer 413. */
type Verdict = "drop" | "too-large" | undefined;

interface Proxy {
  readonly close: () => Promise<void>;
  readonly sent: Sent[];
  /** Runs before a message goes on. */
  before: (message: Sent) => Promise<Verdict> | Verdict;
  /** Rewrites what the server answered. */
  after: (message: Sent, answer: Record<string, unknown>) => Record<string, unknown>;
  readonly url: string;
}

async function startProxy(serverUrl: string): Promise<Proxy> {
  const read = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  };
  const proxy = {
    after: (_message: Sent, answer: Record<string, unknown>) => answer,
    before: (): Verdict => undefined,
    sent: [] as Sent[],
  } as unknown as Proxy;
  const server = createServer(async (req, res) => {
    const raw = await read(req);
    const message: Sent = {
      body: raw.length > 0 ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : null,
      bytes: raw.length,
      method: req.method ?? "",
      path: req.url ?? "",
      status: 0,
    };
    proxy.sent.push(message);
    const verdict = await proxy.before(message);
    if (verdict === "drop") {
      res.destroy();
      return;
    }
    if (verdict === "too-large") {
      message.status = 413;
      res.writeHead(413).end();
      return;
    }
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([name]) => !["connection", "content-length", "host"].includes(name))
    ) as Record<string, string>;
    // A rewritten body goes on; an untouched one goes on as it came.
    const body = message.body ? JSON.stringify(message.body) : undefined;
    const answered = await fetch(`${serverUrl}${message.path}`, {
      headers,
      method: message.method,
      ...(body ? { body } : {}),
    });
    message.status = answered.status;
    const text = await answered.text();
    const changed =
      message.path.endsWith("/state") && answered.ok
        ? JSON.stringify(proxy.after(message, JSON.parse(text) as Record<string, unknown>))
        : text;
    res.writeHead(answered.status, { "content-type": answered.headers.get("content-type") ?? "application/json" });
    res.end(changed);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return Object.assign(proxy, {
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
    url: `http://127.0.0.1:${address.port}`,
  });
}

interface Lane {
  readonly device: Device;
  readonly proxy: Proxy;
  readonly queuePath: string;
  run: (history: History, options?: RunOptions) => ReturnType<typeof runCollectorConnector>;
  /** The cause that the last check-in names. */
  lastError: () => unknown;
  /** The messages that saved state in the latest run. */
  stateWrites: () => Sent[];
  stored: () => Promise<Record<string, unknown>>;
}

interface RunOptions {
  readonly abortSignal?: AbortSignal;
  readonly policy?: Record<string, number>;
}

async function withLane(asUrl: string, name: string, body: (lane: Lane) => Promise<void>): Promise<void> {
  const device = await pairDevice(asUrl, name);
  const proxy = await startProxy(asUrl);
  const connector = await connectorFile();
  const queuePath = join(await mkdtemp(join(tmpdir(), "pdpp-state-changes-queue-")), "outbox.sqlite3");
  let firstOfRun = 0;
  const lane: Lane = {
    device,
    proxy,
    queuePath,
    async run(history, options = {}) {
      await writeFile(connector.historyPath, JSON.stringify(history));
      firstOfRun = proxy.sent.length;
      return await runCollectorConnector({
        ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
        baseUrl: proxy.url,
        connector: {
          args: [connector.path],
          command: process.execPath,
          connector_id: "codex",
          protocol_capabilities: [],
          runtime_requirements: { bindings: {} },
          streams: ["sessions", "rules"],
        },
        deviceId: device.deviceId,
        deviceToken: device.token,
        executionRoot: dirname(connector.path),
        outboxPolicy: { retryBackoffMs: 1, ...options.policy },
        queuePath,
        sourceInstanceId: device.sourceInstanceId,
      });
    },
    lastError: () => proxy.sent.filter((m) => m.path.endsWith("/heartbeat")).at(-1)?.body?.last_error,
    stateWrites: () => proxy.sent.slice(firstOfRun).filter((m) => m.method === "PUT" && m.path.endsWith("/state")),
    stored: async () => {
      const answer = await request(device.stateUrl, "GET", device.headers);
      assert.equal(answer.status, 200);
      return streamsOf(answer.body.state);
    },
  };
  try {
    await body(lane);
  } finally {
    await proxy.close();
  }
}

type Changes = { id: string; operations: { path: string }[]; part: number; parts: number };
const changesOf = (message: Sent) => message.body?.changes as Changes | undefined;
const partsOf = (messages: readonly Sent[]) => messages.map((message) => changesOf(message)?.part);

function queued(lane: Lane): { deadLetter: number; ready: number } {
  const outbox = new LocalDeviceOutbox({ path: lane.queuePath });
  try {
    return outbox.summary({ sourceInstanceId: lane.device.sourceInstanceId });
  } finally {
    outbox.close();
  }
}

// Small parts, so that a small history takes several.
const SMALL: History = { files: 60, size: 100 };
const SMALL_PARTS = { maxStateMessageBytes: 2000 };

for (const backend of BACKENDS) {
  // Each run is a test of its own: reading one very long STATE line takes a while, and each test reports.
  test(`a state of more than 60 MB saves, and then only what changed, on ${backend}`, {
    skip: skipUnless(backend),
  }, async (t) => {
    await withStateServer(backend, async (asUrl) => {
      await withLane(asUrl, "long-history", async (lane) => {
        const history: History = { files: 40_000, size: 1500 };
        const changed: History = { ...history, changed: [7, 20_000, 39_999] };

        await t.test("the first run sends it all in parts below the limit", async () => {
          const expected = inventedState(history);
          assert.ok(JSON.stringify(expected).length > 60_000_000);
          assert.equal((await lane.run(history)).statePutFailed, false);
          assert.ok(lane.stateWrites().length > 12);
          assert.ok(lane.stateWrites().every((message) => changesOf(message) && message.status === 200));
          assert.ok(Math.max(...lane.proxy.sent.map((message) => message.bytes)) < 5_000_000);
          assert.deepEqual(await lane.stored(), expected);
        });

        await t.test("a run with three changed files sends only those", async () => {
          const sentBefore = lane.proxy.sent.length;
          assert.equal((await lane.run(changed)).statePutFailed, false);
          const bytes = lane.proxy.sent.slice(sentBefore).reduce((sum, message) => sum + message.bytes, 0);
          assert.ok(bytes < 100_000, `sent ${bytes} bytes`);
          assert.equal(lane.stateWrites().length, 1);
          assert.deepEqual(await lane.stored(), inventedState(changed));
        });

        await t.test("a run with no change sends no state", async () => {
          assert.equal((await lane.run(changed)).statePutFailed, false);
          assert.deepEqual(lane.stateWrites(), []);
        });
      });
    });
  });

  test(`stops, refusals and older servers, on ${backend}`, { skip: skipUnless(backend) }, async (t) => {
    await withStateServer(backend, async (asUrl) => {
      await t.test("a stop in the middle leaves the old state, and the next run sends the rest", async () => {
        await withLane(asUrl, "stopped", async (lane) => {
          const stop = new AbortController();
          lane.proxy.before = (message) => {
            if (changesOf(message)?.part !== 3) {
              return;
            }
            stop.abort();
            return "drop";
          };
          await assert.rejects(lane.run(SMALL, { abortSignal: stop.signal, policy: SMALL_PARTS }));
          assert.deepEqual(await lane.stored(), {});
          const [{ id, parts }] = lane.stateWrites().map((message) => changesOf(message) as Changes) as [Changes];
          assert.ok(parts > 3);

          lane.proxy.before = () => undefined;
          assert.equal((await lane.run(SMALL, { policy: SMALL_PARTS })).statePutFailed, false);
          assert.deepEqual(
            lane.stateWrites().map((message) => [changesOf(message)?.id, changesOf(message)?.part]),
            Array.from({ length: parts - 2 }, (_, index) => [id, index + 3])
          );
          assert.deepEqual(await lane.stored(), inventedState(SMALL));
          assert.equal(queued(lane).ready, 0);
        });
      });

      await t.test("a state that another writer changed refuses the change, and no dead letter stays", async () => {
        await withLane(asUrl, "other-writer", async (lane) => {
          lane.proxy.before = async (message) => {
            const changes = changesOf(message);
            if (changes && changes.part === changes.parts) {
              await request(lane.device.stateUrl, "PUT", lane.device.headers, { state: { rules: { seen: 9 } } });
            }
            return undefined;
          };
          const refused = await lane.run(SMALL, { policy: SMALL_PARTS });
          assert.equal(refused.statePutFailed, true);
          assert.equal(lane.stateWrites().at(-1)?.status, 409);
          assert.equal(lane.lastError(), undefined, "the next run settles this: nobody is asked to raise a limit");
          assert.deepEqual(await lane.stored(), { rules: { seen: 9 } });
          assert.deepEqual([queued(lane).ready, queued(lane).deadLetter], [0, 0]);

          lane.proxy.before = () => undefined;
          assert.equal((await lane.run(SMALL, { policy: SMALL_PARTS })).statePutFailed, false);
          assert.deepEqual(await lane.stored(), { ...inventedState(SMALL), rules: { seen: 9 } });
        });
      });

      const refusals = [
        {
          name: "the server refuses",
          status: 400,
          refuse: (changes: Changes): Verdict => {
            changes.operations.push({ path: "/$no" });
            return undefined;
          },
        },
        { name: "a proxy finds too large", status: 413, refuse: (): Verdict => "too-large" },
      ];
      for (const { name, status, refuse } of refusals) {
        await t.test(`a part ${name} is removed with the rest, and the next run reads again`, async () => {
          await withLane(asUrl, `refused-part-${status}`, async (lane) => {
            lane.proxy.before = (message) => {
              const changes = changesOf(message);
              return changes?.part === 2 ? refuse(changes) : undefined;
            };
            assert.equal((await lane.run(SMALL, { policy: SMALL_PARTS })).statePutFailed, true);
            assert.deepEqual(partsOf(lane.stateWrites()), [1, 2]);
            assert.equal(lane.stateWrites().at(-1)?.status, status);
            assert.deepEqual(lane.lastError(), status === 413 ? { kind: "saved_place_refused" } : undefined);
            assert.deepEqual([queued(lane).ready, queued(lane).deadLetter], [0, 0]);

            lane.proxy.before = () => undefined;
            assert.equal((await lane.run(SMALL, { policy: SMALL_PARTS })).statePutFailed, false);
            assert.deepEqual(await lane.stored(), inventedState(SMALL));
          });
        });
      }

      await t.test("a part that fails once is sent again before the final run record", async () => {
        await withLane(asUrl, "retried-part", async (lane) => {
          let failed = false;
          lane.proxy.before = (message) => {
            const changes = changesOf(message);
            if (!failed && changes?.part === changes?.parts && changes) {
              failed = true;
              return "drop";
            }
            return undefined;
          };
          assert.equal((await lane.run(SMALL, { policy: SMALL_PARTS })).statePutFailed, false);
          assert.ok(failed);
          assert.deepEqual(await lane.stored(), inventedState(SMALL));
          const last = lane.proxy.sent.filter((message) => message.method !== "GET").at(-1);
          assert.ok(last && !changesOf(last), "nothing after the final record takes its proof away");
          assert.equal(queued(lane).ready, 0);
        });
      });

      await t.test("parts that the server removed meanwhile do not count as saved", async () => {
        await withLane(asUrl, "removed-parts", async (lane) => {
          await request(lane.device.stateUrl, "PUT", lane.device.headers, { state: { rules: { seen: 1 } } });
          // What a reset of the positions does to the waiting parts, without changing what the version covers: a part
          // of another change takes their place.
          lane.proxy.before = async (message) => {
            const changes = changesOf(message);
            if (changes?.part === 2) {
              const other = { ...changes, id: "another", operations: [], part: 1, parts: 2 };
              await request(lane.device.stateUrl, "PUT", lane.device.headers, { changes: other });
            }
            return undefined;
          };
          assert.equal((await lane.run(SMALL, { policy: SMALL_PARTS })).statePutFailed, true);
          assert.deepEqual(await lane.stored(), { rules: { seen: 1 } });
          assert.deepEqual([queued(lane).ready, queued(lane).deadLetter], [0, 0]);
        });
      });

      await t.test("a stream with a key that no path can name goes whole, after the changes", async () => {
        await withLane(asUrl, "refused-key", async (lane) => {
          const history: History = { ...SMALL, withRules: true };
          assert.equal((await lane.run(history)).statePutFailed, false);
          assert.equal((await lane.run({ ...history, changed: [1] })).statePutFailed, false);
          assert.equal(lane.stateWrites().filter((message) => changesOf(message)).length, 1);
          assert.ok(!changesOf(lane.stateWrites()[0] as Sent)?.operations.some((op) => op.path.startsWith("/rules")));
          assert.deepEqual(await lane.stored(), inventedState({ ...history, changed: [1] }));
        });
      });

      await t.test("an older server gets the whole state, the present way", async () => {
        await withLane(asUrl, "older-server", async (lane) => {
          lane.proxy.after = (message, answer) => {
            if (message.method !== "GET") {
              return answer;
            }
            return { ...answer, protocol_capabilities: ["CONDITIONAL_RECORDS"], state_version: undefined };
          };
          assert.equal((await lane.run(SMALL)).statePutFailed, false);
          assert.ok(lane.stateWrites().every((message) => !changesOf(message)));
          assert.ok(lane.proxy.sent.every((message) => !changesOf(message)));
          assert.deepEqual(await lane.stored(), inventedState(SMALL));
        });
      });

      await t.test("parts wait when the server was taken back, and the next run saves the present way", async () => {
        await withLane(asUrl, "taken-back", async (lane) => {
          let reads = 0;
          const older = (answer: Record<string, unknown>) => ({ ...answer, protocol_capabilities: [] });
          // The run's own read sees the ability; the check before the first part does not.
          lane.proxy.after = (message, answer) => {
            if (message.method !== "GET") {
              return answer;
            }
            reads += 1;
            return reads === 1 ? answer : older(answer);
          };
          // A retry far off, so that no drain waits for it.
          const later = { maxRetryAfterMs: 3_600_000 };
          const waiting = await lane.run(SMALL, { policy: { ...SMALL_PARTS, ...later } });
          assert.equal(waiting.statePutFailed, true);
          assert.ok(lane.proxy.sent.every((message) => !changesOf(message)));
          assert.ok(queued(lane).ready > 1);
          assert.equal(queued(lane).deadLetter, 0);

          lane.proxy.after = (message, answer) => (message.method === "GET" ? older(answer) : answer);
          assert.equal((await lane.run(SMALL, { policy: later })).statePutFailed, false);
          assert.deepEqual(await lane.stored(), inventedState(SMALL));
          assert.equal(queued(lane).ready, 0);
          assert.deepEqual(
            (await storedRows(backend, lane.device.connectorInstanceId)).filter((name) => name.startsWith("$changes/")),
            []
          );
        });
      });
    });
  });
}
