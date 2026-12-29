// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A batch that is too large for the server, against the real server routes. A proxy between the collector and the server
// records each batch and can stand in for a smaller limit, a cut connection or a killed collector.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import {
	buildLocalDeviceOutboxId,
	buildLocalDeviceRecordEnvelope,
	LocalDeviceClient,
	LocalDeviceOutbox,
	runCollectorConnector,
} from "@pdpp/collector-runtime";
import { DEFAULT_INGEST_REQUEST_LIMITS } from "../../packages/collector-runtime/src/record-batch-send.ts";
import { getDb } from "../server/db.ts";
import { HOSTED_INGEST_MAX_REQUEST_BYTES } from "../server/hosted-ingest-limits.ts";
import { systemScope } from "../server/person-scope.ts";
import { applyApprovedDeletions } from "../server/requested-deletions.ts";
import { closeHttpServer } from "./helpers/close-test-server.ts";
import {
	type Device,
	pairDevice,
	withStateServer,
} from "./helpers/state-changes-server.ts";

const TEST_SCOPE = systemScope("test");
const MiB = 1024 * 1024;
/** Made-up limits, so that a few thousand bytes stand for a batch or a record that is too large. */
const SMALL_LIMITS = { maxBatchBytes: 4000, serverMaxBytes: 8000 };
/** Bytes of text of a record that is over `SMALL_LIMITS.serverMaxBytes` by itself. */
const OVER = 9000;
const EMITTED_AT = "2026-01-01T00:00:00.000Z";

interface Spec {
	readonly id: string;
	readonly op?: "delete";
	/** Bytes of invented text. */
	readonly size?: number;
	readonly text?: string;
}

const CONNECTOR_SCRIPT = `
import { readFileSync } from "node:fs";
process.stdin.once("data", () => {
  const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
  for (const { id, op, size, text } of JSON.parse(readFileSync(process.argv[2], "utf8"))) {
    send({ type: "RECORD", stream: "messages", key: id, emitted_at: "${EMITTED_AT}", ...(op ? { op } : {}),
      data: { id, session_id: "invented", content: text ?? "x".repeat(size ?? 1) } });
  }
  send({ type: "STATE", stream: "messages", cursor: "end" });
  process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0 }) + "\\n", () => process.exit(0));
});
`;

interface Batch {
	readonly bytes: number;
	readonly id: string;
	readonly keys: readonly string[];
	/** The server's status; 0 when no answer reached the collector. */
	status: number;
}

const accepted = (batch: Batch) => batch.status >= 200 && batch.status < 300;

/** `drop` cuts the connection before the server sees the batch; `lose-answer` after the server has answered. */
type Fault = "drop" | "lose-answer" | undefined;

interface Lane {
	readonly batches: Batch[];
	readonly device: Device;
	/** Called for each batch, with its number in this lane. */
	fault: (index: number) => Fault | Promise<Fault>;
	/** A batch request larger than this gets 413 from in front of the server. */
	limit: number;
	readonly queuePath: string;
	run: (
		records: readonly Spec[],
		options?: RunOptions,
	) => ReturnType<typeof runCollectorConnector>;
	/** Starts the collector as its own process, so that a test can kill it. */
	runProcess: (
		records: readonly Spec[],
		options?: RunOptions,
	) => Promise<{ kill: () => void; done: Promise<void> }>;
	/** The `recover --apply` command itself, as its own process. Resolves with what it printed. */
	recoverCommand: (
		records: readonly Spec[],
	) => Promise<{ code: number | null; output: string }>;
	readonly url: string;
}

interface RunOptions {
	readonly abortSignal?: AbortSignal;
	readonly autoPrune?: { keepRecentBytes: number; keepRecentCount: number };
	readonly batchSize?: number;
	readonly copiedRowIds?: ReadonlySet<string>;
	readonly ingestLimits?: typeof SMALL_LIMITS;
	readonly policy?: Record<string, number>;
}

async function startLane(
	t: TestContext,
	asUrl: string,
	name: string,
): Promise<Lane> {
	const device = await pairDevice(asUrl, name);
	const root = await mkdtemp(join(tmpdir(), "pdpp-batch-too-large-"));
	// Set up before the queue is made: a case that fails leaves none behind either.
	t.after(() => rm(root, { force: true, recursive: true }));
	const connectorPath = join(root, "connector.mjs");
	const recordsPath = join(root, "records.json");
	const queuePath = join(root, "outbox.sqlite3");
	await writeFile(connectorPath, CONNECTOR_SCRIPT);

	const read = async (req: IncomingMessage) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) {
			chunks.push(chunk as Buffer);
		}
		return Buffer.concat(chunks);
	};
	const lane = {
		batches: [] as Batch[],
		fault: () => undefined,
		limit: Number.POSITIVE_INFINITY,
	} as unknown as Lane;
	const server = createServer(async (req, res) => {
		const raw = await read(req);
		let batch: Batch | undefined;
		let fault: Fault;
		if (req.url?.endsWith("/ingest-batches")) {
			const body = JSON.parse(raw.toString("utf8")) as {
				batch_id: string;
				records: { record_key: string }[];
			};
			batch = {
				bytes: raw.length,
				id: body.batch_id,
				keys: body.records.map((r) => r.record_key),
				status: 0,
			};
			lane.batches.push(batch);
			if (raw.length > lane.limit) {
				batch.status = 413;
				res.writeHead(413).end();
				return;
			}
			fault = await lane.fault(lane.batches.length - 1);
		}
		if (fault === "drop") {
			res.destroy();
			return;
		}
		const headers = Object.fromEntries(
			Object.entries(req.headers).filter(
				([header]) =>
					!["connection", "content-length", "host"].includes(header),
			),
		) as Record<string, string>;
		const answered = await fetch(`${asUrl}${req.url}`, {
			headers,
			method: req.method ?? "GET",
			...(raw.length > 0 ? { body: raw } : {}),
		}).catch(() => null);
		if (!answered || fault === "lose-answer") {
			// A server that ends the connection while it refuses a large body answers nothing.
			res.destroy();
			return;
		}
		const text = await answered.text();
		if (batch) {
			batch.status = answered.status;
		}
		res.writeHead(answered.status, {
			"content-type":
				answered.headers.get("content-type") ?? "application/json",
		});
		res.end(text);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => closeHttpServer(server));
	const address = server.address();
	assert.ok(address && typeof address === "object");

	const config = (options: RunOptions) => ({
		baseUrl: `http://127.0.0.1:${address.port}`,
		...(options.autoPrune ? { autoPrune: options.autoPrune } : {}),
		...(options.batchSize ? { batchSize: options.batchSize } : {}),
		...(options.copiedRowIds ? { copiedRowIds: options.copiedRowIds } : {}),
		...(options.ingestLimits ? { ingestLimits: options.ingestLimits } : {}),
		connector: {
			args: [connectorPath, recordsPath],
			command: process.execPath,
			connector_id: "codex",
			protocol_capabilities: [],
			runtime_requirements: { bindings: {} },
			streams: ["messages"],
		},
		deviceId: device.deviceId,
		deviceToken: device.token,
		executionRoot: dirname(connectorPath),
		outboxPolicy: { retryBackoffMs: 1, ...options.policy },
		queuePath,
		sourceInstanceId: device.sourceInstanceId,
	});

	return Object.assign(lane, {
		device,
		queuePath,
		url: `http://127.0.0.1:${address.port}`,
		async run(records: readonly Spec[], options: RunOptions = {}) {
			await writeFile(recordsPath, JSON.stringify(records));
			return await runCollectorConnector({
				...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
				...config(options),
			});
		},
		async recoverCommand(records: readonly Spec[]) {
			await writeFile(recordsPath, JSON.stringify(records));
			const bin = pathToFileURL(
				join(
					import.meta.dirname,
					"../../packages/local-collector/bin/pdpp-local-collector.ts",
				),
			).href;
			const argv = [
				"recover",
				"--apply",
				...["--base-url", `http://127.0.0.1:${address.port}`],
				...[
					"--queue",
					queuePath,
					"--source-instance-id",
					device.sourceInstanceId,
				],
				...["--device-id", device.deviceId, "--device-token", device.token],
				...["--connector", "codex", "--streams", "messages"],
				...["--command", process.execPath],
				...["--args", `${connectorPath} ${recordsPath}`],
			];
			// What the command runs, with the limits added, which no flag sets.
			const script = `import { parseArgs, recoverLocalCollector } from ${JSON.stringify(bin)};
        const options = { ...parseArgs(${JSON.stringify(argv)}), ingestLimits: ${JSON.stringify(SMALL_LIMITS)} };
        process.stdout.write(JSON.stringify(await recoverLocalCollector(options)));`;
			const child = spawn(
				process.execPath,
				["--import", "tsx", "--input-type=module", "--eval", script],
				{
					cwd: join(import.meta.dirname, ".."),
					env: {
						...process.env,
						HOME: root,
						PDPP_LOCAL_COLLECTOR_ALLOW_CUSTOM_COMMAND: "1",
					},
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			t.after(() => child.kill("SIGKILL"));
			let output = "";
			for (const stream of [child.stdout, child.stderr]) {
				stream.on("data", (chunk) => {
					output += chunk;
				});
			}
			const code = await new Promise<number | null>((resolve) =>
				child.once("close", resolve),
			);
			return { code, output };
		},
		async runProcess(records: readonly Spec[], options: RunOptions = {}) {
			await writeFile(recordsPath, JSON.stringify(records));
			const script = `import { runCollectorConnector } from "@pdpp/collector-runtime";
        await runCollectorConnector(${JSON.stringify(config(options))});`;
			const child = spawn(
				process.execPath,
				["--import", "tsx", "--input-type=module", "--eval", script],
				{
					cwd: join(import.meta.dirname, ".."),
					stdio: ["ignore", "ignore", "inherit"],
				},
			);
			const done = new Promise<void>((resolve) =>
				child.once("exit", () => resolve()),
			);
			t.after(() => child.kill("SIGKILL"));
			return { done, kill: () => child.kill("SIGKILL") };
		},
	});
}

/** The messages the server holds, and how many versions it has made of each. */
function held(lane: Lane): {
	contents: Record<string, string>;
	versions: Record<string, number>;
} {
	const rows = getDb()
		.prepare(
			`SELECT record_key, record_json FROM records
        WHERE connector_instance_id = ? AND stream = 'messages' AND deleted = 0 ORDER BY record_key`,
		)
		.all(lane.device.connectorInstanceId) as {
		record_json: string;
		record_key: string;
	}[];
	const versions = getDb()
		.prepare(
			`SELECT record_key, COUNT(*) AS versions FROM record_changes
        WHERE connector_instance_id = ? AND stream = 'messages' GROUP BY record_key`,
		)
		.all(lane.device.connectorInstanceId) as {
		record_key: string;
		versions: number;
	}[];
	return {
		contents: Object.fromEntries(
			rows.map((row) => [
				row.record_key,
				JSON.parse(row.record_json).content as string,
			]),
		),
		versions: Object.fromEntries(
			versions.map((row) => [row.record_key, Number(row.versions)]),
		),
	};
}

function inQueue<T>(lane: Lane, read: (outbox: LocalDeviceOutbox) => T): T {
	const outbox = new LocalDeviceOutbox({ path: lane.queuePath });
	try {
		return read(outbox);
	} finally {
		outbox.close();
	}
}

const queued = (lane: Lane) =>
	inQueue(lane, (outbox) => {
		const { deadLetter, leased, ready } = outbox.summary({
			sourceInstanceId: lane.device.sourceInstanceId,
		});
		return { deadLetter, leased, ready };
	});
const EMPTY = { deadLetter: 0, leased: 0, ready: 0 };

/** Waits until the time is over for which a dead collector still holds its rows. */
async function leasesEnded(lane: Lane): Promise<void> {
	const ends = inQueue(lane, (outbox) =>
		outbox
			.listByKind({
				kind: "record_batch",
				sourceInstanceId: lane.device.sourceInstanceId,
				statuses: ["leased"],
			})
			.map((item) => Date.parse(item.lease_until ?? "")),
	);
	assert.ok(ends.length > 0 && ends.every(Number.isFinite), "a row is held");
	while (Date.now() <= Math.max(...ends)) {
		await delay(20);
	}
}

/** Puts one batch in the queue as a collector that closed batches by count only did. */
function queueOneBatch(lane: Lane, records: readonly Spec[]): void {
	const batchId = "local-batch:queued-before";
	const { deviceId, sourceInstanceId } = lane.device;
	inQueue(lane, (outbox) =>
		outbox.enqueue({
			id: buildLocalDeviceOutboxId({
				kind: "record_batch",
				parts: ["codex", 0, batchId],
				sourceInstanceId,
			}),
			kind: "record_batch",
			payload: {
				batchId,
				batchSeq: 0,
				connectorId: "codex",
				deviceId,
				records: records.map(({ id, size = 1 }) =>
					buildLocalDeviceRecordEnvelope({
						batchId,
						batchSeq: 0,
						connectorId: "codex",
						deviceId,
						record: {
							data: { content: "x".repeat(size), id, session_id: "invented" },
							emitted_at: EMITTED_AT,
							key: id,
							stream: "messages",
							type: "RECORD",
						},
						sourceInstanceId,
					}),
				),
				sourceInstanceId,
			},
			sourceInstanceId,
		}),
	);
}

/** The queued record batches that the server has not taken, with why they wait. */
const waitingBatches = (lane: Lane) =>
	inQueue(lane, (outbox) =>
		outbox.listByKind({
			kind: "record_batch",
			sourceInstanceId: lane.device.sourceInstanceId,
			statuses: ["ready", "leased", "dead_letter"],
		}),
	);

/** What `recover --apply` does: it lists what its copy of the queue holds, makes the dead letters ready, and runs. */
async function recover(
	lane: Lane,
	records: readonly Spec[] = [],
	options: RunOptions = {},
) {
	const copiedRowIds = new Set(
		inQueue(lane, (outbox) => {
			const { sourceInstanceId } = lane.device;
			const ids = outbox.unsentRecordBatchIds(sourceInstanceId);
			outbox.requeueDeadLetters({ sourceInstanceId });
			return ids;
		}),
	);
	return await lane.run(records, { ...options, copiedRowIds });
}

const savedPlace = async (lane: Lane) =>
	(
		await new LocalDeviceClient({
			baseUrl: lane.url,
			deviceId: lane.device.deviceId,
			deviceToken: lane.device.token,
		}).getSourceInstanceState({
			sourceInstanceId: lane.device.sourceInstanceId,
		})
	).state ?? {};

const sized = (count: number, size: number, prefix = "r"): Spec[] =>
	Array.from({ length: count }, (_, index) => ({
		id: `${prefix}${String(index).padStart(2, "0")}`,
		size,
	}));
const keysOf = (records: readonly Spec[]) =>
	records.map((record) => record.id).sort();
const ONCE = (records: readonly Spec[]) =>
	Object.fromEntries(keysOf(records).map((key) => [key, 1]));

test("a batch too large for the server", async (t) => {
	await withStateServer("sqlite", async (asUrl) => {
		await t.test(
			"the limits a collector works with are 8 MiB for a batch and the server's 50 MiB",
			() => {
				assert.equal(HOSTED_INGEST_MAX_REQUEST_BYTES, 50 * MiB);
				assert.deepEqual(DEFAULT_INGEST_REQUEST_LIMITS, {
					maxBatchBytes: 8 * MiB,
					serverMaxBytes: HOSTED_INGEST_MAX_REQUEST_BYTES,
				});
			},
		);

		await t.test(
			"large records are sent in requests under the batch limit and all are stored",
			async (t) => {
				const lane = await startLane(t, asUrl, "large-records");
				const records = sized(30, 1000);
				await lane.run(records, {
					ingestLimits: SMALL_LIMITS,
					policy: { maxAttempts: 1 },
				});
				assert.ok(lane.batches.length > 1);
				assert.ok(
					Math.max(...lane.batches.map((batch) => batch.bytes)) <=
						SMALL_LIMITS.maxBatchBytes,
				);
				assert.ok(lane.batches.every(accepted));
				assert.deepEqual(queued(lane), EMPTY);
				assert.deepEqual(held(lane).versions, ONCE(records));
			},
		);

		await t.test(
			"a batch over the server's limit that already waits in the queue is sent in parts",
			async (t) => {
				const lane = await startLane(t, asUrl, "queued-before");
				const records = sized(6, 1500);
				queueOneBatch(lane, records);
				await lane.run([], {
					ingestLimits: SMALL_LIMITS,
					policy: { maxAttempts: 1 },
				});
				assert.deepEqual(queued(lane), EMPTY);
				assert.deepEqual(held(lane).versions, ONCE(records));
				assert.ok(
					Math.max(...lane.batches.map((batch) => batch.bytes)) <=
						SMALL_LIMITS.maxBatchBytes,
				);
			},
		);

		await t.test(
			"a batch given up as too large waits for `recover`, which then sends it in parts",
			async (t) => {
				const lane = await startLane(t, asUrl, "given-up");
				const records = sized(8, 500);
				queueOneBatch(lane, records);
				inQueue(lane, (outbox) => {
					const { sourceInstanceId } = lane.device;
					const [row] = outbox.claimReady({
						holder: "before",
						leaseMs: 60_000,
						limit: 1,
						sourceInstanceId,
					});
					assert.ok(row);
					outbox.deadLetter({
						error: "local device request failed with status 413",
						holder: "before",
						id: row.id,
						leaseEpoch: row.lease_epoch,
					});
				});
				lane.limit = 2500;
				await lane.run([]);
				assert.deepEqual(
					lane.batches,
					[],
					"a run alone does not send what was given up",
				);
				assert.equal(queued(lane).deadLetter, 1);

				// What `recover --apply` does before it runs.
				inQueue(lane, (outbox) =>
					outbox.requeueDeadLetters({
						sourceInstanceId: lane.device.sourceInstanceId,
					}),
				);
				await lane.run([]);
				assert.deepEqual(queued(lane), EMPTY);
				assert.deepEqual(held(lane).versions, ONCE(records));
			},
		);

		await t.test(
			"a record over the server's limit waits in a normal run, and `recover` sets it aside with a copy",
			async (t) => {
				const lane = await startLane(t, asUrl, "over-limit");
				const written: string[] = [];
				const write = process.stderr.write.bind(process.stderr);
				t.mock.method(process.stderr, "write", (chunk: string, ...rest: []) => {
					written.push(String(chunk));
					return write(chunk, ...rest);
				});
				const records: Spec[] = [
					{ id: "a" },
					{ id: "big", size: OVER },
					{ id: "c" },
					{ id: "d" },
				];
				const keepNothing = { keepRecentBytes: 0, keepRecentCount: 0 };
				const options = {
					autoPrune: keepNothing,
					batchSize: 2,
					ingestLimits: SMALL_LIMITS,
				};
				await lane.run(records, options);
				assert.deepEqual(
					Object.keys(held(lane).contents),
					["a", "c", "d"],
					"the rest of its batch and the batches behind it went out",
				);
				assert.ok(
					!lane.batches.some((batch) => batch.keys.join() === "big"),
					"the record no server takes is not sent",
				);
				assert.equal(queued(lane).deadLetter, 1);
				assert.equal(waitingBatches(lane).length, 1, "only its batch waits");
				const [waiting] = waitingBatches(lane);
				assert.match(
					waiting?.last_error ?? "",
					/record\(s\) of "messages" \(9\d{3} bytes\) over the server's 8000-byte limit/,
				);
				assert.doesNotMatch(waiting?.last_error ?? "", /xxxx|invented|\bbig\b/);
				assert.equal((await savedPlace(lane)).messages, undefined);

				const sent = lane.batches.length;
				await lane.run(records, options);
				assert.equal(lane.batches.length, sent, "another run changes nothing");
				assert.equal(queued(lane).deadLetter, 1);

				await recover(lane, records, options);
				assert.deepEqual(queued(lane), EMPTY);
				assert.notEqual((await savedPlace(lane)).messages, undefined);
				assert.equal(
					inQueue(lane, (outbox) =>
						outbox.refusedRecordCount(lane.device.sourceInstanceId),
					),
					1,
				);
				const aside = written
					.join("")
					.split("\n")
					.filter((line) => line.includes("set aside"));
				assert.equal(aside.length, 1);
				assert.match(aside[0] as string, /messages/);
				assert.doesNotMatch(written.join(""), /xxxx|invented|\bbig\b/);
				const kept = inQueue(lane, (outbox) =>
					outbox.listByKind({
						kind: "record_batch",
						sourceInstanceId: lane.device.sourceInstanceId,
						statuses: ["succeeded"],
					}),
				);
				assert.equal(
					kept.length,
					1,
					"the automatic prune removed every sent batch but the one that holds it",
				);
				assert.match(kept[0]?.last_error ?? "", /^set aside:/);
			},
		);

		await t.test(
			"the `recover --apply` command copies the queue and then sets the record aside",
			async (t) => {
				const lane = await startLane(t, asUrl, "recover-command");
				const records: Spec[] = [
					{ id: "a" },
					{ id: "big", size: OVER },
					{ id: "c" },
				];
				await lane.run(records, { batchSize: 3, ingestLimits: SMALL_LIMITS });
				assert.equal(queued(lane).deadLetter, 1);

				const { code, output } = await lane.recoverCommand(records);
				assert.equal(code, 0, output);
				assert.match(output, /set aside/);
				assert.match(output, /"backup_path": ?"[^"]+\.bak"/);
				assert.deepEqual(queued(lane), EMPTY);
				assert.deepEqual(Object.keys(held(lane).contents), ["a", "c"]);
			},
		);

		await t.test(
			"a record that an older version gave up as `fetch failed` is not set aside by a normal run",
			async (t) => {
				const lane = await startLane(t, asUrl, "fetch-failed");
				queueOneBatch(lane, [
					{ id: "a" },
					{ id: "big", size: OVER },
					{ id: "c" },
				]);
				inQueue(lane, (outbox) => {
					const { sourceInstanceId } = lane.device;
					const [row] = outbox.claimReady({
						holder: "before",
						leaseMs: 60_000,
						limit: 1,
						sourceInstanceId,
					});
					assert.ok(row);
					outbox.deadLetter({
						error: "fetch failed",
						holder: "before",
						id: row.id,
						leaseEpoch: row.lease_epoch,
					});
				});
				await lane.run([], { ingestLimits: SMALL_LIMITS });
				assert.deepEqual(Object.keys(held(lane).contents), ["a", "c"]);
				assert.equal(queued(lane).deadLetter, 1);
				assert.match(
					waitingBatches(lane)[0]?.last_error ?? "",
					/^local record batch waits:.*over the server's 8000-byte limit/,
				);
			},
		);

		await t.test(
			"a record refused under the server's limit is never set aside, and goes once the limit in front is raised",
			async (t) => {
				const lane = await startLane(t, asUrl, "limit-in-front");
				lane.limit = 3000;
				const records: Spec[] = [
					{ id: "a" },
					{ id: "wide", size: 4000 },
					{ id: "c" },
				];
				await lane.run(records, { batchSize: 3 });
				assert.deepEqual(Object.keys(held(lane).contents), ["a", "c"]);
				assert.equal(queued(lane).deadLetter, 1);
				assert.match(
					waitingBatches(lane)[0]?.last_error ?? "",
					/under the server's 50 MiB limit: something in front of it takes less.*recover --apply/,
				);
				await recover(lane);
				assert.equal(queued(lane).deadLetter, 1, "a copy does not give it up");

				lane.limit = Number.POSITIVE_INFINITY;
				await recover(lane);
				assert.deepEqual(queued(lane), EMPTY);
				assert.deepEqual(held(lane).versions, ONCE(records));
			},
		);

		await t.test(
			"a later version of a record waits with the earlier one, and is not overwritten by it",
			async (t) => {
				const lane = await startLane(t, asUrl, "held-versions");
				// The earlier version is too large for what is in front of the server; the later one is not.
				lane.limit = 3000;
				const records: Spec[] = [
					{ id: "k", text: `older${"o".repeat(3000)}` },
					{ id: "x", size: 1500 },
					{ id: "k", text: "newer" },
				];
				await lane.run(records, { batchSize: 3 });
				assert.deepEqual(Object.keys(held(lane).contents), ["x"]);
				// Raised enough for each record, still not for the whole batch.
				lane.limit = 4600;
				await recover(lane);
				assert.deepEqual(queued(lane), EMPTY);
				assert.equal(held(lane).contents.k, "newer");
				assert.equal(held(lane).versions.k, 2);
			},
		);

		await t.test(
			"setting a record aside lets its later version through",
			async (t) => {
				const lane = await startLane(t, asUrl, "aside-then-newer");
				const records: Spec[] = [
					{ id: "k", size: OVER },
					{ id: "k", text: "newer" },
				];
				const options = { batchSize: 2, ingestLimits: SMALL_LIMITS };
				await lane.run(records, options);
				assert.deepEqual(held(lane).contents, {});
				await recover(lane, [], options);
				assert.deepEqual(queued(lane), EMPTY);
				assert.equal(held(lane).contents.k, "newer");
			},
		);

		await t.test(
			"a server with a smaller limit gets halves until they fit, each record once",
			async (t) => {
				const lane = await startLane(t, asUrl, "halves");
				lane.limit = 2500;
				const records = sized(9, 500);
				await lane.run(records, { batchSize: 9, policy: { maxAttempts: 1 } });
				assert.deepEqual(queued(lane), EMPTY);
				assert.deepEqual(held(lane).versions, ONCE(records));
				const taken = lane.batches.filter(accepted);
				assert.deepEqual(
					taken.flatMap((batch) => batch.keys),
					keysOf(records),
					"in the order of the batch",
				);
				assert.equal(
					new Set(taken.map((batch) => batch.id)).size,
					taken.length,
				);
			},
		);

		for (const later of ["a newer version", "a delete"] as const) {
			await t.test(
				`${later} of a record never overtakes the split batch that holds the older one`,
				async (t) => {
					const lane = await startLane(
						t,
						asUrl,
						later === "a delete" ? "delete-order" : "version-order",
					);
					lane.limit = 2500;
					// The server refuses the first batch once it is past the limit, and its first part is cut once.
					let cut = false;
					lane.fault = (index) => {
						if (!cut && lane.batches[index]?.status === 0) {
							cut = true;
							return "drop";
						}
						return undefined;
					};
					const records: Spec[] = [
						{ id: "a", size: 1200 },
						{ id: "k", text: `older${"o".repeat(1200)}` },
						later === "a delete"
							? { id: "k", op: "delete" }
							: { id: "k", text: "newer" },
						{ id: "b" },
					];
					await lane.run(records, { batchSize: 2 });
					await lane.run([], { batchSize: 2 });
					assert.deepEqual(queued(lane), EMPTY);
					// A sync only asks for a deletion. The end of a complete one approves it; the server then carries it out.
					await applyApprovedDeletions(TEST_SCOPE);
					assert.equal(
						held(lane).contents.k,
						later === "a delete" ? undefined : "newer",
					);
					assert.equal(held(lane).versions.k, 2);
					const taken = lane.batches
						.filter(accepted)
						.map((batch) => batch.keys.join());
					assert.ok(
						taken.indexOf("k") < taken.indexOf("k,b"),
						taken.join(" | "),
					);
				},
			);
		}

		// Seven records, of which two fit in a request: the batch splits to three levels.
		const SPLIT = sized(7, 500);
		const splitRun = { batchSize: 7, policy: { maxAttempts: 10 } };
		let requests = 0;
		await t.test(
			"the split of seven records takes several requests",
			async (t) => {
				const lane = await startLane(t, asUrl, "count-requests");
				lane.limit = 2000;
				await lane.run(SPLIT, splitRun);
				requests = lane.batches.filter(accepted).length;
				assert.ok(requests >= 4, `${requests} requests accepted`);
			},
		);

		for (const fault of ["drop", "lose-answer"] as const) {
			await t.test(
				`a stop with ${fault} at any part loses and doubles nothing`,
				async (t) => {
					assert.ok(requests >= 4, `${requests} requests accepted`);
					for (let part = 0; part < requests; part += 1) {
						const lane = await startLane(t, asUrl, `${fault}-${part}`);
						lane.limit = 2000;
						const stop = new AbortController();
						let accepted = 0;
						lane.fault = () => {
							accepted += 1;
							if (accepted !== part + 1) {
								return;
							}
							stop.abort();
							return fault;
						};
						await assert.rejects(
							lane.run(SPLIT, { ...splitRun, abortSignal: stop.signal }),
							`part ${part}`,
						);
						const waiting = inQueue(lane, (outbox) =>
							outbox.listByKind({
								kind: "record_batch",
								sourceInstanceId: lane.device.sourceInstanceId,
								statuses: ["ready"],
							}),
						);
						assert.equal(waiting.length, 1, "the batch still waits, whole");

						lane.fault = () => undefined;
						await delay(5);
						await lane.run(SPLIT, splitRun);
						assert.deepEqual(queued(lane), EMPTY, `part ${part}`);
						assert.deepEqual(held(lane).versions, ONCE(SPLIT), `part ${part}`);
					}
				},
			);
		}

		await t.test(
			"a collector killed at any part loses and doubles nothing",
			async (t) => {
				assert.ok(requests >= 4, `${requests} requests accepted`);
				for (let part = 0; part < requests; part += 1) {
					const lane = await startLane(t, asUrl, `killed-${part}`);
					lane.limit = 2000;
					const options = {
						batchSize: 7,
						policy: { leaseMs: 1500, maxAttempts: 10 },
					};
					let kill = () => {};
					let accepted = 0;
					lane.fault = () => {
						accepted += 1;
						if (accepted !== part + 1) {
							return;
						}
						kill();
						return "lose-answer";
					};
					const child = await lane.runProcess(SPLIT, options);
					kill = child.kill;
					await child.done;
					assert.equal(
						queued(lane).leased,
						1,
						`part ${part}: the dead process still holds the batch`,
					);

					lane.fault = () => undefined;
					await leasesEnded(lane);
					await lane.run(SPLIT, options);
					assert.deepEqual(queued(lane), EMPTY, `part ${part}`);
					assert.deepEqual(held(lane).versions, ONCE(SPLIT), `part ${part}`);
				}
			},
		);
	});
});
