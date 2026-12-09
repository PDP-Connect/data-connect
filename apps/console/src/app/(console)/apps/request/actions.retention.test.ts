// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, type TestContext, test } from "node:test";

let loaded: Promise<typeof import("./actions.ts")> | null = null;
let events: string[] = [];
let capturedRetention: unknown;
let accountScope: { preferencesScope: string; kind: "open" | "signed" } | null =
	{
		preferencesScope: "opaque-person-scope",
		kind: "signed",
	};
let redirectTargets: string[] = [];
const PERSON_SCOPE = "opaque-person-scope";
const SERVER_INITIAL_ACCESS_TOKEN = "synthetic-server-initial-access-token";

function loadActions(): Promise<typeof import("./actions.ts")> {
	loaded ??= (async () => {
		mock.module("server-only", { namedExports: {} });
		mock.module("next/navigation", {
			namedExports: {
				redirect: (target: string) => {
					redirectTargets.push(target);
				},
			},
		});
		mock.module(
			new URL("../../lib/dashboard-access.ts", import.meta.url).href,
			{
				namedExports: {
					requireDashboardAccess: async () => {
						events.push("owner-access");
					},
				},
			},
		);
		mock.module(
			new URL("../../lib/owner-account-scope.ts", import.meta.url).href,
			{
				namedExports: {
					readDashboardOwnerAccountScope: async () => {
						events.push("account-scope");
						return accountScope;
					},
				},
			},
		);
		mock.module(new URL("../../lib/owner-token.ts", import.meta.url).href, {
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
			return await import("./actions.ts");
		} finally {
			if (previousToken === undefined)
				delete process.env.PDPP_DCR_INITIAL_ACCESS_TOKENS;
			else process.env.PDPP_DCR_INITIAL_ACCESS_TOKENS = previousToken;
		}
	})();
	return loaded;
}

async function stageWithExpiry(t: TestContext, expiry?: string) {
	events = [];
	capturedRetention = undefined;
	accountScope = { preferencesScope: PERSON_SCOPE, kind: "signed" };
	const fetchMock = t.mock.method(
		globalThis,
		"fetch",
		async (_url: string | URL | Request, init?: RequestInit) => {
			events.push("stage");
			const body = JSON.parse(String(init?.body)) as {
				authorization_details: Array<{ retention: unknown }>;
			};
			capturedRetention = body.authorization_details[0]?.retention;
			return Response.json({ request_uri: "urn:example:request" });
		},
	);
	const form = new FormData();
	form.set("client_id", "client-123");
	form.set("source_id", "https://example.test/source-123");
	form.set("stream_name", "transactions");
	form.set("retention", "P30D");
	if (expiry !== undefined) form.set("retention_on_expiry", expiry);
	try {
		await (await loadActions()).stageGrantRequestAction(form);
	} finally {
		fetchMock.mock.restore();
	}
}

for (const action of ["anonymize", "delete"] as const) {
	test(`stage action sends explicit ${action} retention through the real producer`, async (t) => {
		await stageWithExpiry(t, action);
		assert.deepEqual(capturedRetention, {
			max_duration: "P30D",
			on_expiry: action,
		});
		assert.deepEqual(events, ["owner-access", "account-scope", "stage"]);
	});
}

test("stage action defaults a missing legacy expiry field to delete", async (t) => {
	await stageWithExpiry(t);
	assert.deepEqual(capturedRetention, {
		max_duration: "P30D",
		on_expiry: "delete",
	});
	assert.deepEqual(events, ["owner-access", "account-scope", "stage"]);
});

test("stage action rejects an invalid expiry value before the real producer fetch", async (t) => {
	await assert.rejects(
		stageWithExpiry(t, "keep"),
		/Invalid retention on-expiry action/,
	);
	assert.deepEqual(events, ["owner-access", "account-scope"]);
});

test("registration uses the admitted account scope and omits owner credentials from the page state", async (t) => {
	const actions = await loadActions();
	const producer = await import("../../lib/operator-grant-request.ts");
	accountScope = { preferencesScope: PERSON_SCOPE, kind: "signed" };
	events = [];
	redirectTargets = [];
	let authorization: string | null = null;
	let registrationBody: Record<string, unknown> | null = null;
	const fetchMock = t.mock.method(
		globalThis,
		"fetch",
		async (input: string | URL | Request, init?: RequestInit) => {
			assert.equal(new URL(String(input)).pathname, "/oauth/register");
			authorization = new Headers(init?.headers).get("authorization");
			registrationBody = JSON.parse(String(init?.body)) as Record<
				string,
				unknown
			>;
			events.push("registration");
			return Response.json({
				client_id: "cli_synthetic",
				client_name: "Example app",
				client_secret: SERVER_INITIAL_ACCESS_TOKEN,
				registration_access_token: SERVER_INITIAL_ACCESS_TOKEN,
			});
		},
	);
	const form = new FormData();
	form.set("client_name", "Example app");
	try {
		await actions.registerGrantRequestClientAction(form);
	} finally {
		fetchMock.mock.restore();
	}
	assert.equal(authorization, `Bearer ${SERVER_INITIAL_ACCESS_TOKEN}`);
	assert.deepEqual(registrationBody, {
		client_name: "Example app",
		token_endpoint_auth_method: "none",
	});
	assert.deepEqual(events, ["owner-access", "account-scope", "registration"]);
	assert.equal(redirectTargets.length, 1);
	const redirectTarget = redirectTargets[0];
	assert.ok(redirectTarget);
	const workspaceId = new URL(
		redirectTarget,
		"http://console.test",
	).searchParams.get("workspace");
	assert.ok(workspaceId);
	assert.equal(redirectTarget?.includes(SERVER_INITIAL_ACCESS_TOKEN), false);
	const workspace = producer.getGrantRequestWorkspace(
		PERSON_SCOPE,
		workspaceId,
	);
	assert.ok(workspace);
	assert.equal("initialAccessToken" in workspace.draft, false);
	assert.equal("subjectId" in workspace.draft, false);
	assert.equal(
		JSON.stringify(workspace).includes(SERVER_INITIAL_ACCESS_TOKEN),
		false,
	);
});

test("registration stops before public DCR when the current account scope is unavailable", async (t) => {
	const previousScope = accountScope;
	accountScope = null;
	events = [];
	const fetchMock = t.mock.method(globalThis, "fetch", async () => {
		events.push("unexpected-http");
		return Response.json(
			{ client_id: "cli_should_not_exist" },
			{ status: 201 },
		);
	});
	const form = new FormData();
	form.set("client_name", "Example app");
	try {
		await assert.rejects(
			(await loadActions()).registerGrantRequestClientAction(form),
			/The current person could not be verified for this workspace/,
		);
	} finally {
		fetchMock.mock.restore();
		accountScope = previousScope;
	}
	assert.deepEqual(events, ["owner-access", "account-scope"]);
	assert.equal(fetchMock.mock.callCount(), 0);
});

test("PAR failures do not copy authorization-server details into workspace state", async (t) => {
	accountScope = { preferencesScope: PERSON_SCOPE, kind: "signed" };
	events = [];
	redirectTargets = [];
	const fetchMock = t.mock.method(globalThis, "fetch", async () =>
		Response.json(
			{ error_description: "Synthetic authorization-server detail" },
			{ status: 403 },
		),
	);
	const form = new FormData();
	form.set("client_id", "client-123");
	form.set("source_id", "https://example.test/source-123");
	form.set("stream_name", "transactions");
	try {
		await (await loadActions()).stageGrantRequestAction(form);
	} finally {
		fetchMock.mock.restore();
	}
	const target = redirectTargets[0];
	assert.ok(target);
	const workspaceId = new URL(target, "http://console.test").searchParams.get(
		"workspace",
	);
	assert.ok(workspaceId);
	const producer = await import("../../lib/operator-grant-request.ts");
	const workspace = producer.getGrantRequestWorkspace(
		PERSON_SCOPE,
		workspaceId,
	);
	assert.equal(workspace?.lastError, "PAR staging failed (403).");
	assert.equal(
		workspace?.lastError?.includes("Synthetic authorization-server detail"),
		false,
	);
	assert.equal(fetchMock.mock.callCount(), 1);
});

test("malformed PAR responses do not copy response text into workspace state", async (t) => {
	accountScope = { preferencesScope: PERSON_SCOPE, kind: "signed" };
	events = [];
	redirectTargets = [];
	const fetchMock = t.mock.method(
		globalThis,
		"fetch",
		async () =>
			new Response('{"error_description":"Synthetic response excerpt', {
				headers: { "Content-Type": "application/json" },
				status: 200,
			}),
	);
	const form = new FormData();
	form.set("client_id", "client-123");
	form.set("source_id", "https://example.test/source-123");
	form.set("stream_name", "transactions");
	try {
		await (await loadActions()).stageGrantRequestAction(form);
	} finally {
		fetchMock.mock.restore();
	}
	const target = redirectTargets[0];
	assert.ok(target);
	const workspaceId = new URL(target, "http://console.test").searchParams.get(
		"workspace",
	);
	assert.ok(workspaceId);
	const producer = await import("../../lib/operator-grant-request.ts");
	const workspace = producer.getGrantRequestWorkspace(
		PERSON_SCOPE,
		workspaceId,
	);
	assert.equal(
		workspace?.lastError,
		"PAR staging returned an invalid response.",
	);
	assert.equal(
		workspace?.lastError?.includes("Synthetic response excerpt"),
		false,
	);
	assert.equal(fetchMock.mock.callCount(), 1);
});

test("failed PAR restaging clears the previous request before the edited draft is shown", async (t) => {
	const actions = await loadActions();
	const producer = await import("../../lib/operator-grant-request.ts");
	accountScope = { preferencesScope: PERSON_SCOPE, kind: "signed" };
	events = [];
	redirectTargets = [];
	let responseNumber = 0;
	const fetchMock = t.mock.method(
		globalThis,
		"fetch",
		async () => {
			responseNumber += 1;
			return responseNumber === 1
				? Response.json({ request_uri: "urn:previous-request" })
				: Response.json({ error: "not a PAR response" });
		},
	);
	const firstForm = new FormData();
	firstForm.set("client_id", "client-123");
	firstForm.set("source_id", "https://example.test/source-123");
	firstForm.set("stream_name", "transactions");
	await actions.stageGrantRequestAction(firstForm);

	const firstTarget = redirectTargets[0];
	assert.ok(firstTarget);
	const workspaceId = new URL(firstTarget, "http://console.test").searchParams.get("workspace");
	assert.ok(workspaceId);
	assert.equal(
		producer.getGrantRequestWorkspace(PERSON_SCOPE, workspaceId)?.stagedRequest?.request_uri,
		"urn:previous-request",
	);

	const editedForm = new FormData();
	editedForm.set("workspace_id", workspaceId);
	editedForm.set("client_id", "client-123");
	editedForm.set("source_id", "https://example.test/source-123");
	editedForm.set("stream_name", "savings");
	await actions.stageGrantRequestAction(editedForm);

	const workspace = producer.getGrantRequestWorkspace(PERSON_SCOPE, workspaceId);
	assert.equal(workspace?.draft.streamName, "savings");
	assert.equal(workspace?.stagedRequest, null);
	assert.equal(workspace?.lastError, "PAR staging returned an invalid response.");
	await assert.rejects(
		producer.approveGrantRequestWorkspace(PERSON_SCOPE, workspaceId, "urn:previous-request", true),
		/No staged request is available yet/,
	);
	assert.equal(fetchMock.mock.callCount(), 2);
});

test("older decision forms cannot act on a newer staged request", async (t) => {
	const actions = await loadActions();
	const producer = await import("../../lib/operator-grant-request.ts");
	accountScope = { preferencesScope: PERSON_SCOPE, kind: "signed" };
	events = [];
	redirectTargets = [];
	let responseNumber = 0;
	const fetchMock = t.mock.method(globalThis, "fetch", async () => {
		responseNumber += 1;
		return Response.json({ request_uri: `urn:request-${responseNumber}` });
	});
	const firstForm = new FormData();
	firstForm.set("client_id", "client-123");
	firstForm.set("source_id", "https://example.test/source-123");
	firstForm.set("stream_name", "transactions");
	await actions.stageGrantRequestAction(firstForm);
	const firstTarget = redirectTargets[0];
	assert.ok(firstTarget);
	const workspaceId = new URL(firstTarget, "http://console.test").searchParams.get("workspace");
	assert.ok(workspaceId);
	const previousRequestUri = producer.getGrantRequestWorkspace(PERSON_SCOPE, workspaceId)?.stagedRequest?.request_uri;
	assert.equal(previousRequestUri, "urn:request-1");

	const secondForm = new FormData();
	secondForm.set("workspace_id", workspaceId);
	secondForm.set("client_id", "client-123");
	secondForm.set("source_id", "https://example.test/source-123");
	secondForm.set("stream_name", "transactions");
	await actions.stageGrantRequestAction(secondForm);
	const currentRequestUri = producer.getGrantRequestWorkspace(PERSON_SCOPE, workspaceId)?.stagedRequest?.request_uri;
	assert.equal(currentRequestUri, "urn:request-2");

	for (const decide of [actions.approveGrantRequestAction, actions.denyGrantRequestAction]) {
		const staleForm = new FormData();
		staleForm.set("workspace_id", workspaceId);
		staleForm.set("decision_confirmation", "yes");
		staleForm.set("expected_request_uri", String(previousRequestUri));
		await decide(staleForm);
	}

	const workspace = producer.getGrantRequestWorkspace(PERSON_SCOPE, workspaceId);
	assert.equal(workspace?.stagedRequest?.request_uri, currentRequestUri);
	assert.equal(workspace?.lastError, "The staged request changed. Reload it before deciding.");
	assert.equal(fetchMock.mock.callCount(), 2);
});

test("stale successful PAR responses cannot replace a newer workspace draft", async (t) => {
	const actions = await loadActions();
	const producer = await import("../../lib/operator-grant-request.ts");
	accountScope = { preferencesScope: PERSON_SCOPE, kind: "signed" };
	events = [];
	redirectTargets = [];
	let responseNumber = 0;
	let signalSecondResponseStarted: (() => void) | undefined;
	let finishSecondResponse: ((response: Response) => void) | undefined;
	const secondResponseStarted = new Promise<void>((resolve) => {
		signalSecondResponseStarted = resolve;
	});
	const fetchMock = t.mock.method(globalThis, "fetch", async () => {
		responseNumber += 1;
		if (responseNumber === 1) {
			return Response.json({ request_uri: "urn:first-request" });
		}
		signalSecondResponseStarted?.();
		return new Promise<Response>((resolve) => {
			finishSecondResponse = resolve;
		});
	});
	const firstForm = new FormData();
	firstForm.set("client_id", "client-123");
	firstForm.set("source_id", "https://example.test/source-123");
	firstForm.set("stream_name", "transactions");
	await actions.stageGrantRequestAction(firstForm);
	const firstTarget = redirectTargets[0];
	assert.ok(firstTarget);
	const workspaceId = new URL(firstTarget, "http://console.test").searchParams.get("workspace");
	assert.ok(workspaceId);

	const pendingStageForm = new FormData();
	pendingStageForm.set("workspace_id", workspaceId);
	pendingStageForm.set("client_id", "client-123");
	pendingStageForm.set("source_id", "https://example.test/source-123");
	pendingStageForm.set("stream_name", "transactions");
	const pendingAction = actions.stageGrantRequestAction(pendingStageForm);
	await secondResponseStarted;

	const editedForm = new FormData();
	editedForm.set("workspace_id", workspaceId);
	editedForm.set("client_id", "client-123");
	editedForm.set("source_id", "https://example.test/source-123");
	editedForm.set("stream_name", "savings");
	await actions.saveGrantRequestDraftAction(editedForm);
	assert.ok(finishSecondResponse);
	finishSecondResponse(Response.json({ request_uri: "urn:late-request" }));
	await pendingAction;

	const workspace = producer.getGrantRequestWorkspace(PERSON_SCOPE, workspaceId);
	assert.equal(workspace?.draft.streamName, "savings");
	assert.equal(workspace?.stagedRequest, null);
	assert.equal(fetchMock.mock.callCount(), 2);
});

test("an older PAR failure does not discard a newer successful stage", async (t) => {
	const actions = await loadActions();
	const producer = await import("../../lib/operator-grant-request.ts");
	accountScope = { preferencesScope: PERSON_SCOPE, kind: "signed" };
	events = [];
	redirectTargets = [];
	let responseNumber = 0;
	let signalOlderStarted: (() => void) | undefined;
	let signalNewerStarted: (() => void) | undefined;
	let finishOlderResponse: ((response: Response) => void) | undefined;
	let finishNewerResponse: ((response: Response) => void) | undefined;
	const olderStarted = new Promise<void>((resolve) => {
		signalOlderStarted = resolve;
	});
	const newerStarted = new Promise<void>((resolve) => {
		signalNewerStarted = resolve;
	});
	const fetchMock = t.mock.method(globalThis, "fetch", async () => {
		responseNumber += 1;
		if (responseNumber === 1) {
			return Response.json({ request_uri: "urn:initial-request" });
		}
		if (responseNumber === 2) {
			signalOlderStarted?.();
			return new Promise<Response>((resolve) => {
				finishOlderResponse = resolve;
			});
		}
		if (responseNumber === 3) {
			signalNewerStarted?.();
			return new Promise<Response>((resolve) => {
				finishNewerResponse = resolve;
			});
		}
		throw new Error("Unexpected PAR request");
	});
	const initialForm = new FormData();
	initialForm.set("client_id", "client-123");
	initialForm.set("source_id", "https://example.test/source-123");
	initialForm.set("stream_name", "transactions");
	await actions.stageGrantRequestAction(initialForm);
	const initialTarget = redirectTargets[0];
	assert.ok(initialTarget);
	const workspaceId = new URL(initialTarget, "http://console.test").searchParams.get("workspace");
	assert.ok(workspaceId);

	const olderForm = new FormData();
	olderForm.set("workspace_id", workspaceId);
	olderForm.set("client_id", "client-123");
	olderForm.set("source_id", "https://example.test/source-123");
	olderForm.set("stream_name", "transactions");
	const olderAction = actions.stageGrantRequestAction(olderForm);
	await olderStarted;

	const newerForm = new FormData();
	newerForm.set("workspace_id", workspaceId);
	newerForm.set("client_id", "client-123");
	newerForm.set("source_id", "https://example.test/source-123");
	newerForm.set("stream_name", "transactions");
	const newerAction = actions.stageGrantRequestAction(newerForm);
	await newerStarted;

	assert.ok(finishOlderResponse);
	finishOlderResponse(Response.json({ error: "older failure" }, { status: 503 }));
	await olderAction;
	assert.equal(
		producer.getGrantRequestWorkspace(PERSON_SCOPE, workspaceId)?.lastError,
		"PAR staging failed (503).",
	);

	assert.ok(finishNewerResponse);
	finishNewerResponse(Response.json({ request_uri: "urn:newer-request" }));
	await newerAction;
	const workspace = producer.getGrantRequestWorkspace(PERSON_SCOPE, workspaceId);
	assert.equal(workspace?.stagedRequest?.request_uri, "urn:newer-request");
	assert.equal(workspace?.lastError, null);
	assert.equal(fetchMock.mock.callCount(), 3);
});

test("an older PAR failure does not discard a successful client registration", async (t) => {
	const actions = await loadActions();
	const producer = await import("../../lib/operator-grant-request.ts");
	accountScope = { preferencesScope: PERSON_SCOPE, kind: "signed" };
	events = [];
	redirectTargets = [];
	let responseNumber = 0;
	let signalOlderStageStarted: (() => void) | undefined;
	let signalRegistrationStarted: (() => void) | undefined;
	let finishOlderStage: ((response: Response) => void) | undefined;
	let finishRegistration: ((response: Response) => void) | undefined;
	const olderStageStarted = new Promise<void>((resolve) => {
		signalOlderStageStarted = resolve;
	});
	const registrationStarted = new Promise<void>((resolve) => {
		signalRegistrationStarted = resolve;
	});
	const fetchMock = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
		responseNumber += 1;
		const pathname = new URL(String(input)).pathname;
		if (pathname === "/oauth/par" && responseNumber === 1) {
			return Response.json({ request_uri: "urn:initial-request" });
		}
		if (pathname === "/oauth/par" && responseNumber === 2) {
			signalOlderStageStarted?.();
			return new Promise<Response>((resolve) => {
				finishOlderStage = resolve;
			});
		}
		if (pathname === "/oauth/register") {
			signalRegistrationStarted?.();
			return new Promise<Response>((resolve) => {
				finishRegistration = resolve;
			});
		}
		throw new Error(`Unexpected request to ${pathname}`);
	});
	const initialForm = new FormData();
	initialForm.set("client_id", "client-old");
	initialForm.set("source_id", "https://example.test/source-123");
	initialForm.set("stream_name", "transactions");
	await actions.stageGrantRequestAction(initialForm);
	const initialTarget = redirectTargets[0];
	assert.ok(initialTarget);
	const workspaceId = new URL(initialTarget, "http://console.test").searchParams.get("workspace");
	assert.ok(workspaceId);

	const olderStageForm = new FormData();
	olderStageForm.set("workspace_id", workspaceId);
	olderStageForm.set("client_id", "client-old");
	olderStageForm.set("source_id", "https://example.test/source-123");
	olderStageForm.set("stream_name", "transactions");
	const olderStageAction = actions.stageGrantRequestAction(olderStageForm);
	await olderStageStarted;

	const registrationForm = new FormData();
	registrationForm.set("workspace_id", workspaceId);
	registrationForm.set("client_id", "client-old");
	registrationForm.set("client_name", "Example app");
	registrationForm.set("source_id", "https://example.test/source-123");
	registrationForm.set("stream_name", "transactions");
	const registrationAction = actions.registerGrantRequestClientAction(registrationForm);
	await registrationStarted;

	assert.ok(finishOlderStage);
	finishOlderStage(Response.json({ error: "older failure" }, { status: 503 }));
	await olderStageAction;
	assert.equal(
		producer.getGrantRequestWorkspace(PERSON_SCOPE, workspaceId)?.lastError,
		"PAR staging failed (503).",
	);

	assert.ok(finishRegistration);
	finishRegistration(Response.json({ client_id: "client-new", client_name: "Example app" }));
	await registrationAction;
	const workspace = producer.getGrantRequestWorkspace(PERSON_SCOPE, workspaceId);
	assert.equal(workspace?.draft.clientId, "client-new");
	assert.equal(workspace?.registeredClient?.client_id, "client-new");
	assert.equal(workspace?.stagedRequest, null);
	assert.equal(workspace?.lastError, null);
	assert.equal(fetchMock.mock.callCount(), 3);
});
