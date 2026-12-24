// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// RFC 9207: every authorization response sent to a client's redirect_uri
// carries `iss`, and `iss` equals the `issuer` of the authorization server
// metadata for the same request. Each test drives a real server through one
// redirect-building path and compares against the live metadata document.

import assert from "node:assert/strict";
import "./helpers/configured-console-origin.ts";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildAuthorizationResponseUrl } from "../server/authorization-response.ts";
import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { startServer } from "../server/index.ts";
import { basicIntrospectionAuthorization } from "../server/introspection-http.ts";
import { computeHostedMcpDecisionDigest } from "../server/routes/as-consent-ui-helpers.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { closeTestServer, type TestServer } from "./helpers/close-test-server.ts";
import {
	TEST_INTROSPECTION_SERVER_OPTS,
	TEST_RS_INTROSPECTION_CREDENTIALS,
} from "./helpers/introspection-test-credentials.ts";

const REDIRECT_URI = "https://client.example/callback";
const REFERENCE_IMPL_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

function startTestServer(
	extra: Record<string, unknown> = {},
): Promise<TestServer> {
	return startServer({
		asPort: 0,
		dbPath: ":memory:",
		ownerAuthPassword: "",
		quiet: true,
		rsPort: 0,
		...TEST_INTROSPECTION_SERVER_OPTS,
		...extra,
	}) as Promise<TestServer>;
}

async function fetchJson(
	url: string,
	init: RequestInit = {},
): Promise<{ body: Record<string, unknown>; status: number }> {
	const resp = await fetch(url, init);
	return {
		body: (await resp.json()) as Record<string, unknown>,
		status: resp.status,
	};
}

function str(record: Record<string, unknown>, field: string): string {
	const value = record[field];
	assert.equal(typeof value, "string", `${field} must be a string`);
	return value as string;
}

function pkceChallenge(verifier: string): string {
	return createHash("sha256").update(verifier).digest("base64url");
}

async function metadataIssuer(asUrl: string): Promise<string> {
	const { body, status } = await fetchJson(
		`${asUrl}/.well-known/oauth-authorization-server`,
	);
	assert.equal(status, 200);
	return str(body, "issuer");
}

interface Manifest {
	connector_id: string;
	source_declaration?: { source?: { id?: string } };
	streams: Array<{ name: string }>;
}

async function registerSpotify(asUrl: string): Promise<Manifest> {
	const raw = JSON.parse(
		readFileSync(
			join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"),
			"utf8",
		),
	);
	const canonical = canonicalConnectorKeyFromManifest(raw);
	const manifest: Manifest = canonical
		? { ...raw, connector_id: canonical }
		: raw;
	const { status } = await fetchJson(`${asUrl}/connectors`, {
		body: JSON.stringify(manifest),
		headers: { "Content-Type": "application/json" },
		method: "POST",
	});
	assert.equal(status, 201);
	const now = new Date().toISOString();
	const connectorInstanceId = `cin_hosted_${manifest.connector_id}`;
	await createSqliteConnectorInstanceStore().upsert({
		connectorId: manifest.connector_id,
		connectorInstanceId,
		createdAt: now,
		displayName: "test account",
		ownerSubjectId: "owner_local",
		sourceBinding: { fixture: connectorInstanceId },
		sourceBindingKey: connectorInstanceId,
		sourceKind: "account",
		status: "active",
		updatedAt: now,
	});
	return manifest;
}

async function registerClient(asUrl: string): Promise<string> {
	const { body, status } = await fetchJson(`${asUrl}/oauth/register`, {
		body: JSON.stringify({
			application_type: "web",
			client_name: "Issuer test client",
			grant_types: ["authorization_code"],
			redirect_uris: [REDIRECT_URI],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		}),
		headers: { "Content-Type": "application/json" },
		method: "POST",
	});
	assert.equal(status, 201);
	return str(body, "client_id");
}

function authorizeUrl(asUrl: string, clientId: string, state: string): URL {
	const url = new URL(`${asUrl}/oauth/authorize`);
	url.searchParams.set("client_id", clientId);
	url.searchParams.set("redirect_uri", REDIRECT_URI);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("state", state);
	url.searchParams.set(
		"code_challenge",
		pkceChallenge(randomBytes(32).toString("base64url")),
	);
	url.searchParams.set("code_challenge_method", "S256");
	return url;
}

async function parkConsentChallenge(
	asUrl: string,
	clientId: string,
	state: string,
): Promise<string> {
	const resp = await fetch(authorizeUrl(asUrl, clientId, state), {
		redirect: "manual",
	});
	assert.equal(resp.status, 302);
	const location = new URL(resp.headers.get("location") ?? "", asUrl);
	const challenge = location.searchParams.get("challenge");
	assert.ok(challenge, "the picker branch must park a consent challenge");
	return challenge;
}

function assertAuthorizationResponse(
	location: URL,
	expectedIssuer: string,
	state: string,
): void {
	assert.equal(location.origin + location.pathname, REDIRECT_URI);
	assert.equal(
		location.searchParams.get("state"),
		state,
		"state must round-trip",
	);
	assert.equal(
		location.searchParams.getAll("iss").length,
		1,
		"iss must appear exactly once",
	);
	assert.equal(
		location.searchParams.get("iss"),
		expectedIssuer,
		"iss must equal the metadata issuer",
	);
}

test("metadata advertises authorization_response_iss_parameter_supported", async () => {
	const server = await startTestServer();
	try {
		const { body, status } = await fetchJson(
			`http://localhost:${server.asPort}/.well-known/oauth-authorization-server`,
		);
		assert.equal(status, 200);
		assert.equal(body.authorization_response_iss_parameter_supported, true);
	} finally {
		await closeTestServer(server);
	}
});

test("loopback discovery and authorization use the same issuer", async () => {
	const server = await startTestServer({ ignoreAmbientPublicUrls: true });
	try {
		const { body, status } = await fetchJson(
			`http://127.0.0.1:${server.rsPort}/.well-known/oauth-protected-resource`,
		);
		assert.equal(status, 200);
		assert.deepEqual(body.authorization_servers, [`http://127.0.0.1:${server.asPort}`]);
		const asUrl = (body.authorization_servers as string[])[0];
		assert.ok(asUrl);
		const issuer = await metadataIssuer(asUrl);
		assert.equal(issuer, asUrl);
		const clientId = await registerClient(asUrl);
		const state = "loopback-discovery";
		const challenge = await parkConsentChallenge(asUrl, clientId, state);
		const rejected = await fetchJson(`${asUrl}/oauth/authorize/consent-challenges/${challenge}/reject`, {
			body: "{}",
			headers: { Accept: "application/json", "Content-Type": "application/json" },
			method: "POST",
		});
		assert.equal(rejected.status, 200);
		const redirect = new URL(str(rejected.body, "redirect_url"));
		assertAuthorizationResponse(redirect, issuer, state);
		const device = await fetchJson(`${asUrl}/oauth/device_authorization`, {
			body: new URLSearchParams({ client_id: "pdpp_cli" }),
			method: "POST",
		});
		assert.equal(device.status, 200);
		const approval = await fetch(`${asUrl}/device/approve`, {
			body: new URLSearchParams({ user_code: str(device.body, "user_code") }),
			method: "POST",
		});
		assert.equal(approval.status, 200);
		const token = await fetchJson(`${asUrl}/oauth/token`, {
			body: new URLSearchParams({
				client_id: "pdpp_cli",
				device_code: str(device.body, "device_code"),
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			}),
			method: "POST",
		});
		assert.equal(token.status, 200);
		const introspection = await fetchJson(`${asUrl}/introspect`, {
			body: new URLSearchParams({ token: str(token.body, "access_token") }),
			headers: { Authorization: basicIntrospectionAuthorization(TEST_RS_INTROSPECTION_CREDENTIALS) },
			method: "POST",
		});
		assert.equal(introspection.status, 200);
		assert.equal(introspection.body.active, true);
		assert.equal(introspection.body.iss, issuer);
	} finally {
		await closeTestServer(server);
	}
});

test("explicit issuer takes precedence over the loopback default", async () => {
	const asIssuer = "https://issuer.example.test";
	const server = await startTestServer({ asIssuer, bindHost: "127.0.0.1", ignoreAmbientPublicUrls: true });
	try {
		const { body, status } = await fetchJson(`http://127.0.0.1:${server.rsPort}/.well-known/oauth-protected-resource`);
		assert.equal(status, 200);
		assert.deepEqual(body.authorization_servers, [asIssuer]);
	} finally {
		await closeTestServer(server);
	}
});

test("explicit AS public URL is advertised unchanged", async () => {
	const asPublicUrl = "https://as.example.test";
	const previous = process.env.AS_PUBLIC_URL;
	process.env.AS_PUBLIC_URL = asPublicUrl;
	try {
		const server = await startTestServer({ ignoreAmbientPublicUrls: false });
		try {
			const { body, status } = await fetchJson(`http://127.0.0.1:${server.rsPort}/.well-known/oauth-protected-resource`);
			assert.equal(status, 200);
			assert.deepEqual(body.authorization_servers, [asPublicUrl]);
		} finally {
			await closeTestServer(server);
		}
	} finally {
		if (previous === undefined) delete process.env.AS_PUBLIC_URL;
		else process.env.AS_PUBLIC_URL = previous;
	}
});

// The decision a console would submit for every offered source and stream,
// bound to the challenge's own review and decision digests.
async function fullDecision(
	asUrl: string,
	challenge: string,
	clientId: string,
): Promise<{
	access_mode: string;
	decision_digest: string;
	grant_expiry: string;
	review_digest: string;
	source_id: string[];
	stream: string[];
	/** The same choice in the form route's vocabulary. */
	form: { selection: string[]; stream: string[] };
}> {
	const model = (
		await fetchJson(`${asUrl}/oauth/authorize/consent-challenges/${challenge}`)
	).body as {
		grantExpiry: { defaultId: string };
		reviewDigest: string;
		sources: Array<{
			id: string;
			selectionValue: string;
			streams: Array<{ id: string; name: string; selectionValue: string }>;
		}>;
	};
	assert.ok(model.sources.length > 0, "the fixture connector must be offered");
	const accessMode = "continuous";
	return {
		access_mode: accessMode,
		decision_digest: computeHostedMcpDecisionDigest({
			accessMode,
			clientId,
			grantExpiry: model.grantExpiry.defaultId,
			sources: model.sources.map((source) => ({
				sourceKey: source.id,
				streamNames: source.streams.map((stream) => stream.name).sort(),
			})),
		}),
		grant_expiry: model.grantExpiry.defaultId,
		review_digest: model.reviewDigest,
		source_id: model.sources.map((source) => source.id),
		stream: model.sources.flatMap((source) =>
			source.streams.map((stream) => stream.id),
		),
		form: {
			selection: model.sources.map((source) => source.selectionValue),
			stream: model.sources.flatMap((source) =>
				source.streams.map((stream) => stream.selectionValue),
			),
		},
	};
}

test("consent-challenge accept returns a code redirect_url with iss equal to the metadata issuer", async () => {
	const server = await startTestServer();
	const asUrl = `http://localhost:${server.asPort}`;
	try {
		await registerSpotify(asUrl);
		const clientId = await registerClient(asUrl);
		const state = "accept-state";
		const challenge = await parkConsentChallenge(asUrl, clientId, state);
		const { form: _form, ...decision } = await fullDecision(
			asUrl,
			challenge,
			clientId,
		);
		const accepted = await fetchJson(
			`${asUrl}/oauth/authorize/consent-challenges/${challenge}/accept`,
			{
				body: JSON.stringify({ ...decision, confirm_reviewed_decision: true }),
				headers: {
					Accept: "application/json",
					"Content-Type": "application/json",
				},
				method: "POST",
			},
		);
		assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
		const location = new URL(str(accepted.body, "redirect_url"));
		assertAuthorizationResponse(location, await metadataIssuer(asUrl), state);
		assert.ok(
			location.searchParams.get("code"),
			"a success redirect carries the code",
		);
	} finally {
		await closeTestServer(server);
	}
});

// The form route re-enters the approval handler with a copy of the request.
// Run it with a derived and with a configured issuer: only the derived one
// reads the request, so only it shows a copy that lost the request's getters.
for (const [label, extra] of [
	["derived", {}],
	["configured", { asIssuer: "https://as.example.test" }],
] as const) {
	test(`POST /oauth/authorize/mcp-package with a consent challenge redirects with iss (${label} issuer)`, async () => {
		const server = await startTestServer(extra);
		const asUrl = `http://localhost:${server.asPort}`;
		try {
			await registerSpotify(asUrl);
			const clientId = await registerClient(asUrl);
			const state = `form-${label}-state`;
			const challenge = await parkConsentChallenge(asUrl, clientId, state);
			const decision = await fullDecision(asUrl, challenge, clientId);
			const form = new URLSearchParams({
				access_mode: decision.access_mode,
				consent_challenge: challenge,
				decision_digest: decision.decision_digest,
				grant_expiry: decision.grant_expiry,
				review_digest: decision.review_digest,
			});
			for (const value of decision.form.selection)
				form.append("selection", value);
			for (const value of decision.form.stream) form.append("stream", value);
			form.set("confirm_reviewed_decision", "1");
			const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package`, {
				body: form.toString(),
				headers: {
					Accept: "text/html",
					"Content-Type": "application/x-www-form-urlencoded",
				},
				method: "POST",
				redirect: "manual",
			});
			assert.equal(resp.status, 302, await resp.clone().text());
			const location = new URL(resp.headers.get("location") ?? "");
			assertAuthorizationResponse(location, await metadataIssuer(asUrl), state);
			assert.ok(
				location.searchParams.get("code"),
				"a success redirect carries the code",
			);
		} finally {
			await closeTestServer(server);
		}
	});
}

test("consent-challenge reject returns an access_denied redirect_url with iss", async () => {
	const server = await startTestServer();
	const asUrl = `http://localhost:${server.asPort}`;
	try {
		const clientId = await registerClient(asUrl);
		const state = "reject-state";
		const challenge = await parkConsentChallenge(asUrl, clientId, state);
		const rejected = await fetchJson(
			`${asUrl}/oauth/authorize/consent-challenges/${challenge}/reject`,
			{
				body: "{}",
				headers: {
					Accept: "application/json",
					"Content-Type": "application/json",
				},
				method: "POST",
			},
		);
		assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
		const location = new URL(str(rejected.body, "redirect_url"));
		assertAuthorizationResponse(location, await metadataIssuer(asUrl), state);
		assert.equal(location.searchParams.get("error"), "access_denied");
		assert.equal(location.searchParams.get("code"), null);
	} finally {
		await closeTestServer(server);
	}
});

test("POST /oauth/authorize/mcp-package/cancel redirects with access_denied and iss", async () => {
	const server = await startTestServer();
	const asUrl = `http://localhost:${server.asPort}`;
	try {
		const clientId = await registerClient(asUrl);
		const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package/cancel`, {
			body: new URLSearchParams({
				client_id: clientId,
				redirect_uri: REDIRECT_URI,
				state: "cancel-state",
			}).toString(),
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			method: "POST",
			redirect: "manual",
		});
		assert.equal(resp.status, 302);
		const location = new URL(resp.headers.get("location") ?? "");
		assertAuthorizationResponse(
			location,
			await metadataIssuer(asUrl),
			"cancel-state",
		);
		assert.equal(location.searchParams.get("error"), "access_denied");
		assert.equal(
			location.searchParams.get("error_description"),
			"The owner denied the request",
		);
	} finally {
		await closeTestServer(server);
	}
});

async function stageSpotifyPendingConsent(asUrl: string, state: string): Promise<string> {
	const manifest = await registerSpotify(asUrl);
	const clientId = await registerClient(asUrl);
	const url = authorizeUrl(asUrl, clientId, state);
	url.searchParams.set(
		"authorization_details",
		JSON.stringify([
			{
				access_mode: "continuous",
				purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
				purpose_description: "Use PDPP data through hosted MCP.",
				source: {
					id:
						manifest.source_declaration?.source?.id ??
						`https://registry.pdpp.dev/connectors/${encodeURIComponent(manifest.connector_id)}`,
					kind: "connector",
				},
				streams: [{ fields: ["*"], name: "*" }],
				type: "https://pdpp.dev/data-access",
			},
		]),
	);
	const authorize = await fetch(url, { redirect: "manual" });
	assert.equal(authorize.status, 302);
	const requestUri = new URL(
		authorize.headers.get("location") ?? "",
		asUrl,
	).searchParams.get("request_uri");
	assert.ok(
		requestUri,
		"authorize must hand off to /consent with a request_uri",
	);
	return requestUri;
}

test("POST /consent/deny returns access_denied to the waiting registered client", async () => {
	const server = await startTestServer({ asIssuer: "https://issuer.example.test" });
	const asUrl = `http://localhost:${server.asPort}`;
	try {
		const state = "pending-consent-denied";
		const requestUri = await stageSpotifyPendingConsent(asUrl, state);

		const deny = await fetch(`${asUrl}/consent/deny`, {
			body: new URLSearchParams({ request_uri: requestUri }).toString(),
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			method: "POST",
			redirect: "manual",
		});
		assert.equal(deny.status, 302);
		const location = new URL(deny.headers.get("location") ?? "");
		assertAuthorizationResponse(location, await metadataIssuer(asUrl), state);
		assert.equal(location.searchParams.get("error"), "access_denied");
		assert.equal(location.searchParams.has("code"), false);
	} finally {
		await closeTestServer(server);
	}
});

test("an app cannot tell a request this server can't meet from one the owner declined", async () => {
	const server = await startTestServer();
	const asUrl = `http://localhost:${server.asPort}`;
	try {
		await registerSpotify(asUrl);
		const clientId = await registerClient(asUrl);
		const state = "same-answer";
		const known = { id: "https://registry.pdpp.dev/connectors/spotify", kind: "connector" };
		const requests = {
			declined: { source: known, streams: [{ fields: ["id", "name"], name: "top_artists" }] },
			"unknown field": { source: known, streams: [{ fields: ["id", "no_such_field"], name: "top_artists" }] },
			"unknown source": {
				source: { id: "https://unknown.example/source", kind: "connector" },
				streams: [{ fields: ["id"], name: "top_artists" }],
			},
			"unknown stream": { source: known, streams: [{ fields: ["id"], name: "no_such_stream" }] },
		};
		const seen: Record<string, unknown> = {};
		for (const [name, request] of Object.entries(requests)) {
			const details = JSON.stringify([
				{
					access_mode: "continuous",
					purpose_code: "https://pdpp.dev/purpose/personalization",
					type: "https://pdpp.dev/data-access",
					...request,
				},
			]);
			const url = authorizeUrl(asUrl, clientId, state);
			url.searchParams.set("authorization_details", details);
			const pushed = await fetch(`${asUrl}/oauth/par`, {
				body: url.searchParams,
				method: "POST",
			});
			const receipt = (await pushed.json()) as Record<string, unknown>;
			const authorize = await fetch(url, { redirect: "manual" });
			const handoff = new URL(authorize.headers.get("location") ?? "", asUrl);
			const requestUri = handoff.searchParams.get("request_uri") ?? "";
			const page = await fetch(new URL(handoff.pathname + handoff.search, asUrl), { headers: { Accept: "text/html" } });
			const html = await page.text();
			assert.equal(page.status, 200, `${name}: ${authorize.headers.get("location")}`);
			assert.match(html, /action="\/consent\/deny"/, name);
			assert.equal(/action="\/consent\/(review|approve)"/.test(html), name === "declined", name);
			if (name !== "declined") {
				const approve = await fetch(`${asUrl}/consent/approve`, {
					body: JSON.stringify({ approval_review_revision: "0".repeat(64), confirm_reviewed_decision: "1", request_uri: requestUri }),
					headers: { Accept: "application/json", "Content-Type": "application/json" },
					method: "POST",
					redirect: "manual",
				});
				const refusal = await approve.text();
				assert.equal(approve.status, 400, `${name}: ${refusal}`);
				assert.doesNotMatch(refusal, /Unsupported pending request fields/, name);
			}
			const deny = await fetch(`${asUrl}/consent/deny`, {
				body: new URLSearchParams({ request_uri: requestUri }),
				method: "POST",
				redirect: "manual",
			});
			seen[name] = {
				authorize: [authorize.status, handoff.pathname, [...handoff.searchParams.keys()]],
				deny: [deny.status, deny.headers.get("location")],
				headers: [...pushed.headers.keys()],
				receipt: [pushed.status, Object.keys(receipt), receipt.expires_in, String(receipt.request_uri).length],
			};
		}
		assert.ok(new URL((seen.declined as { deny: [number, string] }).deny[1]).searchParams.get("error") === "access_denied");
		for (const [name, answer] of Object.entries(seen)) {
			assert.deepEqual(answer, seen.declined, name);
		}
	} finally {
		await closeTestServer(server);
	}
});

test("POST /consent/approve code redirect carries iss equal to the metadata issuer", async () => {
	const server = await startTestServer();
	const asUrl = `http://localhost:${server.asPort}`;
	try {
		const requestUri = await stageSpotifyPendingConsent(asUrl, "consent-state");
		const review = await fetchJson(`${asUrl}/consent/review`, {
			body: JSON.stringify({
				request_uri: requestUri,
				subject_id: "owner_local",
			}),
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
			},
			method: "POST",
		});
		assert.equal(review.status, 200, JSON.stringify(review.body));
		const approve = await fetch(`${asUrl}/consent/approve`, {
			body: new URLSearchParams({
				approval_review_revision: str(review.body, "approval_review_revision"),
				confirm_reviewed_decision: "1", request_uri: requestUri,
			}).toString(),
			headers: {
				Accept: "text/html",
				"Content-Type": "application/x-www-form-urlencoded",
			},
			method: "POST",
			redirect: "manual",
		});
		assert.equal(approve.status, 302, await approve.clone().text());
		const location = new URL(approve.headers.get("location") ?? "");
		assertAuthorizationResponse(
			location,
			await metadataIssuer(asUrl),
			"consent-state",
		);
		assert.ok(
			location.searchParams.get("code"),
			"a success redirect carries the code",
		);
	} finally {
		await closeTestServer(server);
	}
});

test("iss matches the metadata issuer when the configured issuer has a trailing slash", async () => {
	// The metadata route normalizes the configured issuer; `iss` must take the
	// same path, or a client that compares the two byte for byte rejects sign-in.
	const server = await startTestServer({
		asIssuer: "https://as.example.test/",
	});
	const asUrl = `http://localhost:${server.asPort}`;
	try {
		const clientId = await registerClient(asUrl);
		const issuer = await metadataIssuer(asUrl);
		assert.equal(issuer, "https://as.example.test");
		const resp = await fetch(`${asUrl}/oauth/authorize/mcp-package/cancel`, {
			body: new URLSearchParams({
				client_id: clientId,
				redirect_uri: REDIRECT_URI,
				state: "slash-state",
			}).toString(),
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			method: "POST",
			redirect: "manual",
		});
		assert.equal(resp.status, 302);
		assertAuthorizationResponse(
			new URL(resp.headers.get("location") ?? ""),
			issuer,
			"slash-state",
		);
	} finally {
		await closeTestServer(server);
	}
});

test("buildAuthorizationResponseUrl keeps existing query params, omits absent state, and replaces a client-supplied iss", () => {
	const url = new URL(
		buildAuthorizationResponseUrl(
			"https://client.example/cb?keep=1&iss=forged",
			"https://as.example.test",
			{
				code: "abc",
				state: null,
			},
		),
	);
	assert.equal(url.searchParams.get("keep"), "1");
	assert.equal(url.searchParams.get("code"), "abc");
	assert.equal(url.searchParams.has("state"), false);
	assert.deepEqual(url.searchParams.getAll("iss"), ["https://as.example.test"]);
});
