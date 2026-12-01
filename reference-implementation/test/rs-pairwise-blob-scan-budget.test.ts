// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { codeToStatus } from "../server/routes/ref-error-status.ts";
import { mountRsBlobRead } from "../server/routes/rs-read.ts";

const SOURCE = "https://sources.example/blob-scan-budget";
const INTERNAL = "cin_blob_scan_internal";
const HANDLE = "inst_v1_blob_scan_client";
const BLOB_ID = "blob_scan_budget";

type Row = { connector_id: string; connector_instance_id: string; record_key: string; stream: string };
type Page = { nextCursor: { record_key: string; stream: string } | null; rows: Row[] };

const row = (key: string): Row => ({
	connector_id: "scan-connector",
	connector_instance_id: INTERNAL,
	record_key: key,
	stream: "files",
});

/**
 * Drive the real blob route against a stubbed storage seam. `pages` is the sequence of binding
 * pages storage returns; `onPage` runs inside each page read, which is where a slow database
 * would spend time or a client would disconnect.
 */
async function invokeBlob(options: {
	limits?: Record<string, unknown>;
	onPage?: (index: number, close: () => void) => void;
	pages: Page[];
	visibleKey?: string;
}) {
	const raw = new EventEmitter();
	let clock = 0;
	const counts = { pageReads: 0, recordReads: 0 };
	const sent: unknown[] = [];
	const headers: Record<string, string> = {};
	let errorBody: { code?: string | undefined; message?: string | undefined } | undefined;
	let handler: ((req: unknown, res: unknown) => Promise<void>) | undefined;
	const app = {
		get: (_path: string, ...args: unknown[]) => {
			handler = args.at(-1) as typeof handler;
			return app;
		},
	};
	const tokenInfo = {
		client_id: "scan-client",
		grant: { source: { id: SOURCE }, streams: [{ instance_ids: [INTERNAL], name: "files" }] },
		grant_id: "scan-grant",
		pdpp_instance_bindings: [{ instance_id: HANDLE, rs_instance: INTERNAL, source_id: SOURCE, stream: "files" }],
		pdpp_token_kind: "client",
		subject_id: "scan-subject",
	};
	mountRsBlobRead(app as never, {
		canonicalConnectorKey: (id: string) => id,
		createBlobStore: () => ({
			listBlobBindingsPage: async () => {
				const index = counts.pageReads++;
				options.onPage?.(index, () => raw.emit("close"));
				clock += 1;
				return options.pages[index] ?? { nextCursor: null, rows: [] };
			},
			loadContentAddressedBlob: async () => ({
				blob_id: BLOB_ID,
				data: Buffer.from("blob bytes"),
				mime_type: "text/plain",
				size_bytes: 10,
			}),
		}),
		createRequestAbortSignal: (request: { raw: EventEmitter }, message: string) => {
			const controller = new AbortController();
			const abort = () => controller.abort(new Error(message));
			request.raw.on("close", abort);
			return { cleanup: () => request.raw.off("close", abort), signal: controller.signal };
		},
		buildOwnerReadGrant: () => ({ streams: [] }),
		getRecord: async (_binding: unknown, _stream: string, key: string) => {
			counts.recordReads++;
			if (key !== options.visibleKey) throw Object.assign(new Error("missing"), { code: "not_found" });
			return { data: { blob_ref: { blob_id: BLOB_ID } }, id: key };
		},
		handleError: (_res: unknown, error: { code?: string; message?: string }) => {
			errorBody = { code: error.code, message: error.message };
			sent.push(codeToStatus[error.code ?? "api_error"]);
		},
		opts: { blobReadBudget: { now: () => clock, ...options.limits } },
		ownerSubjectIdForBindings: () => "scan-subject",
		resolveGrantManifest: async () => ({
			manifest: {},
			storageBinding: { connector_id: "scan-connector" },
		}),
		resolveReadRequestBindings: async () => ({
			bindings: [{ connectorId: "scan-connector", connectorInstanceId: INTERNAL }],
			warnings: [],
		}),
		validatePairwiseReadBindingOwnership: async () => undefined,
	} as never);
	assert.ok(handler);
	await handler(
		{
			headers: {},
			params: { blob_id: BLOB_ID },
			path: `/v1/blobs/${BLOB_ID}`,
			query: { instance_id: HANDLE },
			raw,
			tokenInfo,
		},
		{
			send: (body: unknown) => sent.push(body),
			setHeader: (name: string, value: string) => {
				headers[name.toLowerCase()] = value;
			},
		},
	);
	return { counts, errorBody, headers, sent };
}

test("an ordinary authorized blob read still resolves within the budget", async () => {
	const result = await invokeBlob({ pages: [{ nextCursor: null, rows: [row("a"), row("b")] }], visibleKey: "b" });
	assert.equal(result.errorBody, undefined);
	assert.deepEqual(result.sent.map(String), ["blob bytes"]);
});

test("a deadline that passes during a storage page read gives a retryable 503 with no bytes", async () => {
	const pages: Page[] = [
		{ nextCursor: { record_key: "a", stream: "files" }, rows: [row("a")] },
		{ nextCursor: null, rows: [row("b")] },
	];
	const result = await invokeBlob({ limits: { deadlineMs: 1 }, pages, visibleKey: "b" });
	assert.equal(result.errorBody?.code, "blob_validation_unavailable");
	assert.deepEqual(result.sent, [503]);
	assert.equal(result.headers["retry-after"], "1");
	assert.equal(result.counts.pageReads, 1, "no page is read after the deadline");
	assert.equal(result.counts.recordReads, 0, "no candidate is validated after the deadline");
});

test("page and candidate budgets stop an unresolved scan with 503, and a spent traversal stays 404", async () => {
	const forever = (index: number): Page => ({
		nextCursor: { record_key: `k${index}`, stream: "files" },
		rows: [row(`k${index}`)],
	});
	const byPages = await invokeBlob({ limits: { maxPages: 2 }, pages: [forever(0), forever(1), forever(2)] });
	assert.equal(byPages.errorBody?.code, "blob_validation_unavailable");
	assert.equal(byPages.counts.pageReads, 2);
	const byCandidates = await invokeBlob({
		limits: { maxCandidates: 2 },
		pages: [{ nextCursor: null, rows: [row("a"), row("b"), row("c")] }],
	});
	assert.equal(byCandidates.errorBody?.code, "blob_validation_unavailable");
	assert.equal(byCandidates.counts.recordReads, 2);
	const exhausted = await invokeBlob({ pages: [{ nextCursor: null, rows: [row("a")] }] });
	assert.equal(exhausted.errorBody?.code, "blob_not_found");
});

test("a cursor that does not advance is rejected instead of spinning", async () => {
	const stuck = { record_key: "a", stream: "files" };
	const result = await invokeBlob({
		pages: [
			{ nextCursor: stuck, rows: [row("a")] },
			{ nextCursor: stuck, rows: [row("b")] },
			{ nextCursor: stuck, rows: [row("c")] },
		],
	});
	assert.equal(result.errorBody?.code, "blob_validation_unavailable");
	assert.equal(result.counts.pageReads, 2);
});

test("a client that disconnects during a page read starts no further query and gets no response", async () => {
	const result = await invokeBlob({
		onPage: (index, close) => {
			if (index === 0) close();
		},
		pages: [
			{ nextCursor: { record_key: "a", stream: "files" }, rows: [row("a")] },
			{ nextCursor: null, rows: [row("b")] },
		],
		visibleKey: "b",
	});
	assert.equal(result.counts.pageReads, 1);
	assert.equal(result.counts.recordReads, 0);
	assert.deepEqual(result.sent, []);
	assert.equal(result.errorBody, undefined);
});

test("the private binding coordinates never appear in the retryable error", async () => {
	const result = await invokeBlob({ limits: { maxCandidates: 0 }, pages: [{ nextCursor: null, rows: [row("a")] }] });
	const serialized = JSON.stringify(result.errorBody);
	assert.ok(!serialized.includes(INTERNAL) && !serialized.includes("scan-connector"));
});
