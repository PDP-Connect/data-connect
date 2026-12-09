// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { validateCoreSelectionRequest } from "../../../../../../reference-implementation/server/core-source-authorization.ts";
import type {
	GrantRequestDraft,
	GrantRequestWorkspace,
} from "./operator-grant-request.ts";

let loaded: Promise<typeof import("./operator-grant-request.ts")> | null = null;
let parBody: Record<string, unknown> | null = null;
const PERSON_SCOPE = "opaque-person-scope";
const SERVER_INITIAL_ACCESS_TOKEN = "synthetic-server-initial-access-token";

function loadProducer(): Promise<typeof import("./operator-grant-request.ts")> {
	loaded ??= (async () => {
		mock.module("server-only", { namedExports: {} });
		mock.module("./verify-session.ts", {
			namedExports: { verifyDashboardSession: async () => undefined },
		});
		mock.module("./owner-token.ts", {
			namedExports: {
				referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
				getAsInternalUrl: () => "http://127.0.0.1:1",
				getReferencePublicOrigin: async () => "https://as.example.test",
				withOwnerSessionCookie: async (init: RequestInit = {}) => init,
				ReferenceServerUnreachableError: class extends Error {},
			},
		});
		const previousToken = process.env.PDPP_DCR_INITIAL_ACCESS_TOKENS;
		process.env.PDPP_DCR_INITIAL_ACCESS_TOKENS = SERVER_INITIAL_ACCESS_TOKEN;
		try {
			return await import("./operator-grant-request.ts");
		} finally {
			if (previousToken === undefined)
				delete process.env.PDPP_DCR_INITIAL_ACCESS_TOKENS;
			else process.env.PDPP_DCR_INITIAL_ACCESS_TOKENS = previousToken;
		}
	})();
	return loaded;
}

function requestBodyFromCurl(curl: string): Record<string, unknown> {
	const data = curl.match(/--data '([^']+)'/);
	assert.ok(data, "stage example includes a request body");
	const body = data[1];
	assert.ok(body);
	return JSON.parse(body) as Record<string, unknown>;
}

test("real grant producer emits a contract-shaped instance pin and retention matching its example", async (t) => {
	const producer = await loadProducer();
	const fetchMock = t.mock.method(
		globalThis,
		"fetch",
		async (_url: string | URL | Request, init?: RequestInit) => {
			parBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return Response.json({ request_uri: "urn:example:request" });
		},
	);

	const workspace = await producer.stageGrantRequest(PERSON_SCOPE, undefined, {
		clientId: "client-123",
		connectionId: "cin_selected_b",
		sourceId: "https://example.test/source-123",
		streamName: "transactions",
		retention: "P30D",
		retentionOnExpiry: "anonymize",
	} satisfies Partial<GrantRequestDraft>);
	assert.equal(fetchMock.mock.callCount(), 1);
	assert.ok(parBody);
	const detail = (
		parBody.authorization_details as Record<string, unknown>[]
	)[0];
	assert.ok(detail);
	assert.deepEqual(detail.retention, {
		max_duration: "P30D",
		on_expiry: "anonymize",
	});
	assert.equal(detail.access_mode, "single_use");
	assert.equal(
		detail.source && (detail.source as Record<string, unknown>).id,
		"https://example.test/source-123",
	);
	const selection = detail.streams as Record<string, unknown>[];
	assert.ok(selection[0]);
	assert.equal(selection[0].name, "transactions");
	assert.deepEqual(selection[0].instance_ids, ["cin_selected_b"]);
	assert.equal("connection_id" in selection[0], false);
	assert.deepEqual(validateCoreSelectionRequest(detail), detail);

	const examples = await producer.buildGrantRequestExamples(workspace);
	const exampleBody = requestBodyFromCurl(examples.stageCurl);
	const exampleDetail = (
		exampleBody.authorization_details as Record<string, unknown>[]
	)[0];
	assert.ok(exampleDetail);
	assert.deepEqual(exampleDetail.retention, detail.retention);
	assert.deepEqual(exampleDetail.streams, detail.streams);
	assert.equal(exampleDetail.client_id, undefined);
	assert.equal(exampleBody.client_id, "client-123");
	assert.deepEqual(workspace.stagedRequest, {
		request_uri: "urn:example:request",
	});
});

test("retention defaults to delete, including drafts saved before the action field existed", async () => {
	const producer = await loadProducer();
	const draft = producer.createDefaultGrantRequestDraft();
	assert.equal(draft.retentionOnExpiry, "delete");
	const legacy = producer.updateGrantRequestWorkspaceDraft(
		PERSON_SCOPE,
		undefined,
		{
			retention: "P30D",
		},
	);
	const oldDraft = { ...legacy.draft } as Partial<GrantRequestDraft>;
	delete oldDraft.retentionOnExpiry;
	const examples = await producer.buildGrantRequestExamples({
		...legacy,
		draft: oldDraft as GrantRequestDraft,
	} satisfies GrantRequestWorkspace);
	const detail = (
		requestBodyFromCurl(examples.stageCurl).authorization_details as Record<
			string,
			unknown
		>[]
	)[0];
	assert.ok(detail);
	assert.deepEqual(detail.retention, {
		max_duration: "P30D",
		on_expiry: "delete",
	});
});

test("registration keeps the configured token and unapproved response fields out of the workspace", async (t) => {
	const producer = await loadProducer();
	let authorization: string | null = null;
	const fetchMock = t.mock.method(
		globalThis,
		"fetch",
		async (_url: string | URL | Request, init?: RequestInit) => {
			authorization = new Headers(init?.headers).get("authorization");
			return Response.json({
				application_type: "web",
				client_id: "cli_synthetic",
				client_name: "Example app",
				client_secret: SERVER_INITIAL_ACCESS_TOKEN,
				metadata: { registration_access_token: SERVER_INITIAL_ACCESS_TOKEN },
				redirect_uris: ["https://example.test/callback"],
				registration_access_token: SERVER_INITIAL_ACCESS_TOKEN,
				token_endpoint_auth_method: "none",
			});
		},
	);
	const workspace = await producer.registerGrantRequestClient(
		PERSON_SCOPE,
		undefined,
		{
			clientName: "Example app",
			initialAccessToken: SERVER_INITIAL_ACCESS_TOKEN,
		} as Partial<GrantRequestDraft>,
	);
	assert.equal(authorization, `Bearer ${SERVER_INITIAL_ACCESS_TOKEN}`);
	assert.equal(workspace.draft.clientName, "Example app");
	assert.equal("initialAccessToken" in workspace.draft, false);
	assert.equal("subjectId" in workspace.draft, false);
	assert.deepEqual(workspace.registeredClient, {
		application_type: "web",
		client_id: "cli_synthetic",
		client_name: "Example app",
		redirect_uris: ["https://example.test/callback"],
		token_endpoint_auth_method: "none",
	});
	assert.equal(
		JSON.stringify(workspace).includes(SERVER_INITIAL_ACCESS_TOKEN),
		false,
	);
	const examples = await producer.buildGrantRequestExamples(workspace);
	assert.match(
		examples.registerCurl,
		/Authorization: Bearer <initial-access-token>/,
	);
	assert.equal(
		examples.registerCurl.includes(SERVER_INITIAL_ACCESS_TOKEN),
		false,
	);
	assert.equal(fetchMock.mock.callCount(), 1);
});

test("registration errors do not copy authorization-server details into the workspace error", async (t) => {
	const producer = await loadProducer();
	const fetchMock = t.mock.method(globalThis, "fetch", async () =>
		Response.json(
			{
				error_description: `Rejected credential ${SERVER_INITIAL_ACCESS_TOKEN}`,
			},
			{ status: 401 },
		),
	);
	await assert.rejects(
		producer.registerGrantRequestClient(PERSON_SCOPE, undefined, {
			clientName: "Example app",
		}),
		(error: Error) => {
			assert.equal(error.message, "Client registration failed (401).");
			assert.equal(error.message.includes(SERVER_INITIAL_ACCESS_TOKEN), false);
			return true;
		},
	);
	assert.equal(fetchMock.mock.callCount(), 1);
});

test("PAR only records a successful response with a canonical request URI", async (t) => {
	const producer = await loadProducer();
	const workspace = producer.updateGrantRequestWorkspaceDraft(
		PERSON_SCOPE,
		undefined,
		{
			clientId: "client-123",
			sourceId: "https://example.test/source-123",
			streamName: "transactions",
		},
	);
	let responseBody: unknown = { error: "not a PAR response" };
	const fetchMock = t.mock.method(globalThis, "fetch", async () =>
		Response.json(responseBody),
	);
	for (const invalid of [{ error: "not a PAR response" }, []]) {
		responseBody = invalid;
		await assert.rejects(
			producer.stageGrantRequest(
				PERSON_SCOPE,
				workspace.workspaceId,
				workspace.draft,
			),
			/PAR staging returned an invalid response/,
		);
		assert.equal(
			producer.getGrantRequestWorkspace(PERSON_SCOPE, workspace.workspaceId)
				?.stagedRequest,
			null,
		);
	}
	assert.equal(fetchMock.mock.callCount(), 2);
});

test("a successful re-registration invalidates a staged request when its client changes", async (t) => {
	const producer = await loadProducer();
	const fetchMock = t.mock.method(
		globalThis,
		"fetch",
		async (input: string | URL | Request) => {
			const path = new URL(String(input)).pathname;
			if (path === "/oauth/par") {
				return Response.json({ request_uri: "urn:previous-client-request" });
			}
			assert.equal(path, "/oauth/register");
			return Response.json({ client_id: "client-456", client_name: "Example app" });
		},
	);
	const staged = await producer.stageGrantRequest(PERSON_SCOPE, undefined, {
		clientId: "client-123",
		sourceId: "https://example.test/source-123",
		streamName: "transactions",
	});

	const registered = await producer.registerGrantRequestClient(
		PERSON_SCOPE,
		staged.workspaceId,
		{},
	);
	assert.equal(registered.draft.clientId, "client-456");
	assert.equal(registered.stagedRequest, null);
	assert.equal(fetchMock.mock.callCount(), 2);
});

test("a late PAR response cannot replace a newer workspace draft", async (t) => {
	const producer = await loadProducer();
	let signalFetchStarted: (() => void) | undefined;
	let finishFetch: ((response: Response) => void) | undefined;
	const fetchStarted = new Promise<void>((resolve) => {
		signalFetchStarted = resolve;
	});
	const fetchMock = t.mock.method(globalThis, "fetch", async () => {
		signalFetchStarted?.();
		return new Promise<Response>((resolve) => {
			finishFetch = resolve;
		});
	});
	const initial = producer.updateGrantRequestWorkspaceDraft(PERSON_SCOPE, undefined, {
		clientId: "client-123",
		sourceId: "https://example.test/source-123",
		streamName: "transactions",
	});
	const pendingStage = producer.stageGrantRequest(
		PERSON_SCOPE,
		initial.workspaceId,
		initial.draft,
	);
	await fetchStarted;

	const edited = producer.updateGrantRequestWorkspaceDraft(PERSON_SCOPE, initial.workspaceId, {
		clientId: "client-123",
		sourceId: "https://example.test/source-123",
		streamName: "savings",
	});
	assert.ok(finishFetch);
	finishFetch(Response.json({ request_uri: "urn:late-request" }));

	const returned = await pendingStage;
	const current = producer.getGrantRequestWorkspace(PERSON_SCOPE, edited.workspaceId);
	assert.equal(returned.workspaceId, edited.workspaceId);
	assert.equal(current?.draft.streamName, "savings");
	assert.equal(current?.stagedRequest, null);
	assert.equal(fetchMock.mock.callCount(), 1);
});

test("invalid nonempty expiry action is rejected before HTTP", async (t) => {
	const producer = await loadProducer();
	const fetchMock = t.mock.method(globalThis, "fetch", async () =>
		Response.json({ request_uri: "urn:example" }),
	);
	await assert.rejects(
		producer.stageGrantRequest(PERSON_SCOPE, undefined, {
			clientId: "client-123",
			sourceId: "https://example.test/source-123",
			streamName: "transactions",
			retentionOnExpiry: "keep",
		}),
		/on-expiry action/,
	);
	assert.equal(fetchMock.mock.callCount(), 0);
});

test("connection picker retains accounts when the public source differs from the storage connector key", async (t) => {
	const producer = await loadProducer();
	const sourceId = "https://sources.example.test/fixture";
	const connections = [
		{
			connector_id: "fixture",
			connector_instance_id: "cin_a",
			status: "active",
		},
		{
			connector_id: "fixture",
			connector_instance_id: "cin_b",
			status: "active",
		},
	];
	const fetchMock = t.mock.method(
		globalThis,
		"fetch",
		async (input: string | URL | Request) => {
			const url = new URL(String(input));
			if (url.pathname === "/_ref/connections") {
				assert.equal(url.searchParams.get("connector_id"), sourceId);
				return Response.json({ data: connections, object: "list" });
			}
			assert.equal(url.pathname, "/_ref/connectors");
			const connectionId = url.searchParams.get("connection");
			assert.ok(connectionId === "cin_a" || connectionId === "cin_b");
			return Response.json({
				data: [
					{
						connection_id: connectionId,
						connector_id: "fixture",
						display_name: connectionId === "cin_a" ? "Account A" : "Account B",
						streams: ["transactions"],
					},
				],
				object: "list",
			});
		},
	);
	const workspace = producer.updateGrantRequestWorkspaceDraft(
		PERSON_SCOPE,
		undefined,
		{
			sourceId,
			streamName: "transactions",
		},
	);
	assert.deepEqual(
		(await producer.loadConnectionPinOptions(workspace.draft)).options,
		[
			{ label: "Account A", value: "cin_a" },
			{ label: "Account B", value: "cin_b" },
		],
	);
	assert.equal(fetchMock.mock.callCount(), 3);
});
