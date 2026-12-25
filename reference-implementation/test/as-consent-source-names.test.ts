// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { approvalConfirmFirst, approvalCopies, approvalDuration, approvalLabels, approvalPurpose, unverifiedAppWarning } from "@pdpp/display";

import { escapeHtml, renderKeyValueList } from "../server/hosted-ui.ts";
import type { MountAsConsentContext } from "../server/routes/as-consent.ts";
import { mountAsConsent } from "../server/routes/as-consent.ts";
import { mintReadAuthority } from "./helpers/people/read-authority.ts";

// The consent review routes act for the signed-in person, so every request carries one.
const SIGNED_IN = await mintReadAuthority("person_session", "owner_local");
import {
	type ConsentSourceNameLookup,
	type ConsentUiRenderer,
	consentDisplayAccounts,
	createConsentSourceNameLookup,
	renderPendingGrantConsentHtml,
	resolvePendingSourceNames,
	type PendingGrant,
} from "../server/routes/as-consent-ui-helpers.ts";

type Handler = (req: unknown, res: unknown) => unknown | Promise<unknown>;

class FakeApp {
	readonly routes = new Map<string, Handler[]>();

	get(path: string, ...handlers: unknown[]): this {
		this.routes.set(`GET ${path}`, handlers as Handler[]);
		return this;
	}

	post(path: string, ...handlers: unknown[]): this {
		this.routes.set(`POST ${path}`, handlers as Handler[]);
		return this;
	}
}

const consentUi: ConsentUiRenderer = {
	escapeHtml,
	renderActionRow: (actions) =>
		actions
			.map((action) => `<button>${escapeHtml(action.label)}</button>`)
			.join("\n"),
	renderHostedDocument: ({ body }) =>
		`<!doctype html><html><body>${body}</body></html>`,
	renderKeyValueList,
	renderPageIntro: ({ title }) => `<h1>${escapeHtml(title)}</h1>`,
	renderResultState: ({ title, body }) =>
		`<div>${escapeHtml(title)}${escapeHtml(body)}</div>`,
	renderSurface: ({ children }) => `<section>${children}</section>`,
};

const REVIEW = {
	access_mode: "one_time",
	ai_training_consented: null,
	client: { client_id: "example-client", registration_mode: "pre_registered" },
	client_claims: null,
	expires_at: null,
	purpose_code: "data_access",
	purpose_description: null,
	resolved_streams: [
		{ name: "saved_tracks", instance_ids: ["cin_spotify_1"], fields: [] },
	],
	retention: null,
	selection_preset: null,
	source: { id: "spotify", kind: "connector" },
	source_declaration: { digest: "source-digest", version: "v1" },
	subject: { id: "owner_local" },
	version: "reference.approval-review.v1",
};
const PENDING = {
	review: REVIEW,
	reviewRevision: "review-revision",
	request: {
		client: { client_id: "example-client" },
		selection: {
			streams: [{ name: "saved_tracks", instance_ids: ["cin_spotify_1"] }],
		},
		source_binding: { id: "spotify", kind: "connector" },
	},
} as unknown as PendingGrant;
const SINGLE_PENDING = {
	request: {
		client: { client_id: "example-client" },
		selection: {
			streams: [{ name: "saved_tracks", instance_ids: ["cin_spotify_1"] }],
		},
		source_binding: { id: "spotify", kind: "connector" },
	},
} as unknown as PendingGrant;

test("review shows untagged source text and only tags a time meaning when its language is known", async () => {
	for (const meaningLanguage of ["fr", null]) {
		const pending = structuredClone(PENDING);
		assert.ok(pending.review?.version === "reference.approval-review.v1");
		pending.review.resolved_streams = [{
			...pending.review.resolved_streams[0]!,
			time_constraint: { field: "saved_at", since: "2026-01-01" },
		}];
		pending.consentDisplay = {
			sourceName: "Declared & source",
			sourceNameLanguage: null,
			streamLabels: {},
			allStreamsCount: null,
			timeTerms: { saved_tracks: { meaning: "Ajouté & conservé", meaningLanguage } },
		};
		const response = await invoke(mount(async () => "Distinct account", pending), "GET /consent", "html");
		const html = String(response.body);
		assert.equal(response.statusCode, 200);
		assert.match(html, /data-approval-declaration-label data-authorship="manifest">Declared &amp; source<\/bdi>/u);
		if (meaningLanguage) {
			assert.match(html, /<bdi lang="fr">Ajouté &amp; conservé<\/bdi>/u);
		} else {
			assert.match(html, /Counted by [^<]+: Ajouté &amp; conservé\./u);
		}
	}
});

test("picker marks client field minima without adding a second lock or changing no-minimum fields", () => {
	const appName = "Example & App";
	function render(necessity: "required" | "optional", hasMinimum: boolean, schemaRequired = false) {
		const streams = [{ name: "saved_tracks", fields: ["title", "artist"], necessity }];
		const pending = {
			request: {
				client: { client_display: { name: appName }, client_id: "example-client" },
				selection: { access_mode: "one_time", streams },
				source_binding: { id: "spotify", kind: "connector" },
			},
			resolvedStreams: streams,
			consentDisplay: {
				requestedMinimums: hasMinimum ? [{ stream: "saved_tracks", fields: ["title"] }] : [],
				requiredFields: { saved_tracks: schemaRequired ? ["title"] : [] },
				streamLabels: {},
			},
		} as unknown as PendingGrant;
		const html = renderPendingGrantConsentHtml(pending, "request-uri", null, "_csrf", "PDPP", consentUi);
		return {
			field: html.match(/<label class="hosted-ui-narrow-field"><input[^>]+value="title"[^>]*>[^]*?<\/label>/u)?.[0] ?? "",
			postCopies: html.match(/<input type="hidden" name="narrow_fields_[^"]+" value="title"/gu)?.length ?? 0,
		};
	}
	const required = render("required", true);
	assert.match(required.field, /checked disabled/u);
	assert.match(required.field, /Example &amp; App needs this field\./u);
	assert.equal(required.postCopies, 1);

	const optional = render("optional", true);
	assert.match(optional.field, /Without this field, Example &amp; App gets none of these records\./u);
	assert.doesNotMatch(optional.field, /disabled/u);
	assert.equal(optional.postCopies, 0);

	const noMinimum = render("required", false);
	assert.match(noMinimum.field, /checked/u);
	assert.doesNotMatch(noMinimum.field, /disabled|needs this field|Without this field/u);
	assert.equal(noMinimum.postCopies, 0);

	const overlap = render("required", true, true);
	assert.equal(overlap.field.match(/disabled/gu)?.length, 1);
	assert.equal(overlap.field.match(/class="pdpp-caption"/gu)?.length, 1);
	assert.equal(overlap.postCopies, 1);
});

/** The full name on each source row, keyed by that row’s frozen account ids. */
function accountLines(html: string): Record<string, string> {
	const lines: Record<string, string> = {};
	for (const row of html.replace(/<\/?bdi>/gu, "").matchAll(/data-account-ids="([^"]*)">([\s\S]*?)<\/div><\/div>/gu)) {
		lines[row[1]!] = row[2]!.match(/<bdi data-approval-reviewed-source-name>([^<]*)/u)?.[1] ?? "";
	}
	return lines;
}

/** No frozen account id is page text in full; the console shows at most its last eight characters. */
function assertNoFullAccountId(html: string, ids: readonly string[], message?: string): void {
	const visible = html.replace(/<details[\s\S]*?<\/details>/gu, "");
	assert.doesNotMatch(visible, /<p class="pdpp-caption">Account/u, message ?? "no account caption");
	for (const id of ids) {
		assert.doesNotMatch(visible, new RegExp(`>[^<]*${id}`, "u"), message ?? id);
	}
}

function mount(
	resolveSourceName?: ConsentSourceNameLookup,
	pending: PendingGrant = PENDING,
): FakeApp {
	const app = new FakeApp();
	const ctx = {
		agentConnectAttemptStore: {
			complete: async () => {},
			fail: async () => {},
		},
		buildPendingConsentRequestUri: (deviceCode: string) =>
			`request:${deviceCode}`,
		canReadPendingConsent: async () => true,
		getPersonalPendingConsent: async () => null,
		requireReadAuthority: (_req: unknown, _res: unknown, next: () => void) => next(),
		consentStore: {
			approveGrant: async () => ({
				grant: { grant_id: "grant" },
				token: "token",
			}),
			denyGrant: async () => true,
			getPendingConsentByApprovalId: async () => null,
			getPendingConsentByDeviceCode: async () => pending,
			parseRequestUri: (requestUri: string) =>
				requestUri === "request-uri" ? "device-code" : null,
		},
		consentUi,
		consumeConsentExchangeCode: async () => ({ ok: false }),
		createConsentExchangeCode: async () => "exchange-code",
		handleError: (_res: unknown, err: unknown) => {
			throw err;
		},
		issueOAuthAuthorizationCodeForDeviceCode: async () => null,
		issueOAuthAuthorizationCodeForPackageDeviceCode: async () => null,
		ownerAuth: {
			csrfFieldName: "_csrf",
			enabled: false,
			ensureCsrfToken: () => "csrf",
			requireCsrf: (_req: unknown, _res: unknown, next: () => void) => next(),
			requireOwnerSession: (_req: unknown, _res: unknown, next: () => void) =>
				next(),
			subjectId: "owner_local",
		},
		pdppError: (
			res: unknown,
			status: number,
			code: string,
			message: string,
		) => {
			(res as { status: (code: number) => { json: (body: unknown) => void } })
				.status(status)
				.json({ error: { code, message } });
		},
		providerName: "PDPP",
		resolveBaseUrl: () => "https://pdpp.test",
		resolveIssuer: () => "https://pdpp.test",
		resolveSourceName,
		setReferenceTraceId: () => {},
	};
	mountAsConsent(
		app as unknown as Parameters<typeof mountAsConsent>[0],
		ctx as unknown as MountAsConsentContext,
	);
	return app;
}

function makeResponse(): {
	body?: unknown;
	statusCode: number;
	response: unknown;
} {
	const captured = { body: undefined as unknown, statusCode: 200 };
	const response = {
		json(body: unknown) {
			captured.body = body;
			return response;
		},
		redirect(_status: number, url: string) {
			captured.body = url;
			return response;
		},
		send(body: unknown) {
			captured.body = body;
			return response;
		},
		setHeader: () => {},
		status(code: number) {
			captured.statusCode = code;
			return response;
		},
	};
	return {
		get body() {
			return captured.body;
		},
		get statusCode() {
			return captured.statusCode;
		},
		response,
	};
}

function makeRequest(accept: "html" | "json") {
	return {
		accepts: () => accept,
		// A page's Allow carries the person's tick.
		body: { confirm_reviewed_decision: "1", request_uri: "request-uri" },
		is: () => false,
		query: { request_uri: "request-uri" },
		readAuthority: SIGNED_IN,
	};
}

async function invoke(app: FakeApp, route: string, accept: "html" | "json") {
	const handlers = app.routes.get(route);
	assert.ok(handlers, `${route} mounted`);
	const response = makeResponse();
	await handlers.at(-1)?.(makeRequest(accept), response.response);
	return response;
}

test("GET consent passes resolved source names to the consent renderer", async () => {
	const seen: Array<{ connectorId: string; connectionId: string | null }> = [];
	const app = mount(async (source) => {
		seen.push(source);
		return "Spotify · Personal listening";
	}, SINGLE_PENDING);

	const response = await invoke(app, "GET /consent", "html");

	assert.equal(response.statusCode, 200);
	assert.match(String(response.body).replace(/<\/?bdi>/gu, ""), /Spotify[\s\S]*Personal listening/);
	assert.deepEqual(seen, [
		{ consentSourceName: "Spotify", connectorId: "spotify", connectionId: "cin_spotify_1", matchSourceDeclaration: true, sourceKind: "connector" },
	]);
});

test("a consent page names connections for the person reading it, never a default owner", async () => {
	const readFor: string[] = [];
	const caps = {
		canonicalConnectorKey: (id: string) => id,
		getConnectorManifest: async () => ({
			connector_id: "spotify",
			display_name: "Spotify",
			source_declaration: { source: { id: "spotify", kind: "connector" } },
		}),
		listRegisteredConnectorIds: async () => ["spotify"],
		listActiveBindingsForGrant: async ({ ownerSubjectId }: { ownerSubjectId: string }) => {
			readFor.push(ownerSubjectId);
			return ownerSubjectId === "person_b" ? [{ connectorInstanceId: "cin_spotify_1", display_name: "Listening for B" }] : [];
		},
		projectBindingForWire: (binding: { connectorInstanceId: string; display_name: string }) => ({
			connection_id: binding.connectorInstanceId,
			display_name: binding.display_name,
		}),
	} as unknown as Parameters<typeof createConsentSourceNameLookup>[0];
	const app = mount(createConsentSourceNameLookup(caps), SINGLE_PENDING);
	const handlers = app.routes.get("GET /consent");
	assert.ok(handlers);
	const response = makeResponse();
	await handlers.at(-1)?.(
		{ ...makeRequest("html"), readAuthority: await mintReadAuthority("person_session", "person_b") },
		response.response,
	);
	assert.equal(response.statusCode, 200);
	assert.deepEqual(readFor, ["person_b"]);
	assert.match(String(response.body).replace(/<\/?bdi>/gu, ""), /Listening for B/);
});

test("HTML consent review resolves a server name only for the frozen source and account", async () => {
	const pending = structuredClone(PENDING);
	pending.request.source_binding = {
		id: "different-provider",
		kind: "connector",
	};
	pending.request.selection = {
		streams: [{ name: "other_records", instance_ids: ["different-account"] }],
	};
	const seen: Array<{ connectorId: string; connectionId: string | null }> = [];
	const app = mount(async (source) => {
		seen.push(source);
		return source.connectorId === "spotify" &&
			source.connectionId === "cin_spotify_1"
			? "Spotify · Personal listening"
			: "DIFFERENT SOURCE";
	}, pending);
	for (const route of ["GET /consent", "POST /consent/review"]) {
		const response = await invoke(app, route, "html");
		assert.equal(response.statusCode, 200);
		assert.match(String(response.body).replace(/<\/?bdi>/gu, ""), /Spotify[\s\S]*Personal listening/);
		assert.doesNotMatch(
			String(response.body).replace(/<\/?bdi>/gu, ""),
			/<p class="pdpp-caption">Account/,
		);
		assert.ok(!String(response.body).includes("DIFFERENT SOURCE"));
		assert.ok(String(response.body).includes('data-source-id="spotify"'));
		assert.ok(
			String(response.body).includes('data-account-ids="cin_spotify_1"'),
		);
	}
	assert.deepEqual(
		seen,
		Array(2).fill({
			consentSourceName: "Spotify",
			connectorId: "spotify",
			connectionId: "cin_spotify_1",
			matchSourceDeclaration: true,
			sourceKind: "connector",
		}),
	);
});

test("JSON consent review is byte-identical with or without a source-name lookup", async () => {
	const withoutLookup = await invoke(mount(), "POST /consent/review", "json");
	let lookups = 0;
	const withLookup = await invoke(
		mount(async () => {
			lookups += 1;
			return "Spotify";
		}),
		"POST /consent/review",
		"json",
	);

	assert.equal(
		JSON.stringify(withLookup.body),
		JSON.stringify(withoutLookup.body),
	);
	assert.equal(
		lookups,
		0,
		"JSON review returns before owner-facing labels are resolved",
	);
});

test("reviewed source fallback preserves distinct frozen URLs with the same path", async () => {
	for (const id of [
		"https://personal.example.test/spotify",
		"https://work.example.test/spotify",
	]) {
		const pending = structuredClone(PENDING);
		assert.ok(pending.review?.version === "reference.approval-review.v1");
		pending.review.source.id = id;
		const response = await invoke(
			mount(undefined, pending),
			"GET /consent",
			"html",
		);
		assert.equal(response.statusCode, 200);
		assert.ok(
			String(response.body).includes(id),
			"default approval must preserve the complete frozen source identity",
		);
	}
});

test("reviewed accounts with the same display name are told apart as the console tells them apart", async () => {
	const pending = structuredClone(PENDING);
	assert.ok(pending.review?.version === "reference.approval-review.v1");
	const stream = pending.review.resolved_streams[0];
	assert.ok(stream);
	stream.instance_ids = [
		"first-account",
		"second-account",
	];
	const seen: Array<string | null> = [];
	const app = mount(async ({ connectionId }) => {
		seen.push(connectionId);
		return {
			name: "Spotify · Listening",
			presentationName: connectionId === "first-account" ? "Spotify · Account 1" : "Spotify · Account 2",
		};
	}, pending);
	const response = await invoke(app, "GET /consent", "html");
	const html = (String(response.body)).replace(/<\/?bdi>/gu, "");
	// Same label under one service: a stable number for each account.
	assert.deepEqual(accountLines(html), {
		"first-account": "Spotify · Account 1",
		"second-account": "Spotify · Account 2",
	});
	assert.deepEqual(seen, ["first-account", "second-account"]);
	assert.match(
		html,
		/What it can read[\s\S]*Spotify · Account 1/,
	);
});

test("a review requesting only the second of three unnamed Steam accounts preserves its number or uses the service", async () => {
	const pending = structuredClone(PENDING);
	assert.ok(pending.review?.version === "reference.approval-review.v1");
	pending.review.source.id = "steam";
	pending.review.resolved_streams[0]!.instance_ids = ["cin_steam_second"];
	const bindings = ["first", "second", "third"].map((name, index) => ({
		connectorInstanceId: `cin_steam_${name}`,
		createdAt: `2026-12-0${index + 1}T00:00:00Z`,
		displayName: "Steam",
	}));
	const caps = {
		canonicalConnectorKey: (id: string) => id,
		getConnectorManifest: async () => ({
			display_name: "Steam",
			source_declaration: { source: { id: "steam", kind: "connector" } },
		}),
		listActiveBindingsForGrant: async () => [...bindings].reverse(),
		projectBindingForWire: (binding: (typeof bindings)[number]) => ({
			connection_id: binding.connectorInstanceId,
			display_name: binding.displayName,
		}),
	} as unknown as Parameters<typeof createConsentSourceNameLookup>[0];
	const lookup = createConsentSourceNameLookup(caps);
	for (const scenario of ["inventory", "unavailable", "subset", "renamed"] as const) {
		if (scenario === "subset") {
			pending.review.resolved_streams[0]!.instance_ids = ["cin_steam_second", "cin_steam_third"];
		}
		if (scenario === "renamed") {
			bindings.splice(2);
			bindings[0]!.displayName = "Steam - Home";
			pending.review.resolved_streams[0]!.instance_ids = ["cin_steam_first", "cin_steam_second"];
		}
		const unavailable = scenario === "unavailable" || scenario === "subset";
		const response = await invoke(
			mount(unavailable ? async () => ({ name: "Steam" }) : lookup, pending),
			"GET /consent",
			"html",
		);
		assert.equal(response.statusCode, 200);
		const lines = accountLines(String(response.body));
		const expected = {
			inventory: { cin_steam_second: "Steam · Account 2" },
			unavailable: { cin_steam_second: "Steam" },
			subset: { cin_steam_second: "Steam", cin_steam_third: "Steam" },
			renamed: { cin_steam_first: "Steam · Home", cin_steam_second: "Steam" },
		};
		assert.deepEqual(lines, expected[scenario], scenario);
	}
});

test("final default page labels one account without a name as the console does", async () => {
	for (const scenario of ["missing", "empty", "throws"]) {
		const caps = {
			canonicalConnectorKey: (id: string) => id,
			getConnectorManifest: async () => ({
				display_name: "Spotify",
				source_declaration: { source: { id: "spotify", kind: "connector" } },
			}),
			listActiveBindingsForGrant: async () => {
				if (scenario === "throws") throw new Error("name store unavailable");
				return scenario === "missing"
					? []
					: [{ connectorInstanceId: "cin_spotify_1", display_name: "" }];
			},
			projectBindingForWire: (binding: {
				connectorInstanceId: string;
				display_name: string;
			}) => ({
				connection_id: binding.connectorInstanceId,
				display_name: binding.display_name,
			}),
		} as unknown as Parameters<typeof createConsentSourceNameLookup>[0];
		const response = await invoke(
			mount(createConsentSourceNameLookup(caps)),
			"GET /consent",
			"html",
		);
		assert.equal(response.statusCode, 200);
		const html = String(response.body).replace(/<\/?bdi>/gu, "");
		// One unnamed account shows the service, including after a failed lookup.
		assert.deepEqual(accountLines(html), { cin_spotify_1: "Spotify" }, scenario);
		assertNoFullAccountId(html, ["cin_spotify_1"], scenario);
	}
});

test("final default page groups each account with only its frozen kinds and limits", async () => {
	for (const scenario of ["distinct", "same", "throws"]) {
		const pending = structuredClone(PENDING);
		assert.ok(pending.review?.version === "reference.approval-review.v1");
		pending.review.resolved_streams = [
			{
				name: "saved_tracks",
				instance_ids: ["first-account"],
				fields: ["artist"],
				time_constraint: { field: "saved_at", since: "2026-01-01" },
			},
			{
				name: "playlists",
				instance_ids: ["second-account"],
				fields: ["title"],
				resources: ["playlist-second-only"],
			},
		];
		const response = await invoke(
			mount(async ({ connectionId }) => {
				if (scenario === "throws") throw new Error("name lookup unavailable");
				if (scenario === "same") return "Spotify · Listening";
				return connectionId === "first-account"
					? "Spotify · First listening"
					: "Spotify · Second listening";
			}, pending),
			"GET /consent",
			"html",
		);
		const html = (String(response.body)).replace(/<\/?bdi>/gu, "");
		const groups =
			html.match(
				/<div class="hosted-ui-consent-account-group">[\s\S]*?(?=<div class="hosted-ui-consent-account-group">|<\/section>)/g,
			) ?? [];
		assert.equal(groups.length, 2, scenario);
		const first = groups.find((group) =>
			group.includes('data-account-ids="first-account"'),
		);
		const second = groups.find((group) =>
			group.includes('data-account-ids="second-account"'),
		);
		assert.ok(first);
		assert.ok(second);
		const expected = {
			distinct: ["Spotify · First listening", "Spotify · Second listening"],
			same: ["Spotify · Listening", "Spotify · Listening"],
			throws: ["Spotify", "Spotify"],
		}[scenario]!;
		assert.deepEqual(accountLines(html), { "first-account": expected[0], "second-account": expected[1] }, scenario);
		assert.match(first, /Saved tracks/);
		assert.doesNotMatch(first, /Playlists|playlist-second-only|Fields: Title/);
		assert.match(first, /Fields: Artist/);
		assert.match(first, /From Jan\u00a01,\u00a02026 \(included\) onward/);
		assert.match(second, /Playlists/);
		assert.match(second, /Fields: Title/);
		assert.doesNotMatch(second, /Saved tracks|Fields: Artist|2026-01-01/);

	}
});

test("final default page shows the number of specific records and keeps their identifiers in Technical details", async () => {
  const pending = structuredClone(PENDING);
  assert.ok(pending.review?.version === "reference.approval-review.v1");
  const stream = pending.review.resolved_streams[0]!;
  stream.resources = ["playlist-one", "playlist-two"];
  const response = await invoke(mount(undefined, pending), "GET /consent", "html");
  const html = String(response.body);
  assert.match(html, /Only 2 specific records/);
  const [, facts = ""] = html.match(/<details class="hosted-ui-details" data-approval-final-facts>([\s\S]*?)<\/details>/) ?? [];
  assert.match(facts, /Only these records: <bdi>playlist-one, playlist-two<\/bdi>/);
  assert.doesNotMatch(html.replace(facts, ""), /playlist-one|playlist-two/);
  assert.match(html, /Technical details/);
});

test("multi-account final groups named without a service part are told apart by stable account numbers", async () => {
	const pending = structuredClone(PENDING);
	assert.ok(pending.review?.version === "reference.approval-review.v1");
	pending.review.resolved_streams = [
		{ name: "saved_tracks", instance_ids: ["first-account"], fields: [] },
		{ name: "playlists", instance_ids: ["second-account"], fields: [] },
	];
	const response = await invoke(
		mount(
			async ({ connectionId }) =>
				connectionId === "first-account"
					? { name: "Work Listening", presentationName: "Work Listening · Account 1" }
					: { name: "Work  Listening", presentationName: "Work  Listening · Account 2" },
			pending,
		),
		"GET /consent",
		"html",
	);
	const groups =
		String(response.body).replace(/<\/?bdi>/gu, "").match(
			/<div class="hosted-ui-consent-account-group">[\s\S]*?(?=<div class="hosted-ui-consent-account-group">|<\/section>)/g,
		) ?? [];
	assert.equal(groups.length, 2);
	const first = groups.find((group) =>
		group.includes('data-account-ids="first-account"'),
	);
	const second = groups.find((group) =>
		group.includes('data-account-ids="second-account"'),
	);
	assert.ok(first);
	assert.ok(second);
	// The existing account numbers survive even when the older name field has no service prefix.
	assert.match(first, /Work Listening · Account 1/);
	assert.match(second, /Work {2}Listening · Account 2/);
	assert.match(first, /Saved tracks/);
	assert.doesNotMatch(first, /Playlists/);
	assert.match(second, /Playlists/);
	assert.doesNotMatch(second, /Saved tracks/);
});

test("one requested account shows its name, and a number when another connection shares that name", async () => {
	for (const scenario of ["same", "lookalike", "one", "throws"]) {
		const caps = {
			canonicalConnectorKey: (id: string) => id,
			getConnectorManifest: async () => ({
				display_name: "Spotify",
				source_declaration: { source: { id: "spotify", kind: "connector" } },
			}),
			listActiveBindingsForGrant: async () => {
				if (scenario === "throws")
					throw new Error("connection count unavailable");
				const first = {
					connectorInstanceId: "cin_spotify_1",
					display_name: "Work Listening",
				};
				return scenario === "one"
					? [first]
					: [
							first,
							{
								connectorInstanceId: "cin_spotify_2",
								display_name:
									scenario === "lookalike"
										? "Work  Listening"
										: "Work Listening",
							},
						];
			},
			projectBindingForWire: (binding: {
				connectorInstanceId: string;
				display_name: string;
			}) => ({
				connection_id: binding.connectorInstanceId,
				display_name: binding.display_name,
			}),
		} as unknown as Parameters<typeof createConsentSourceNameLookup>[0];
		const lookup = createConsentSourceNameLookup(caps);
		for (const pending of [SINGLE_PENDING, PENDING]) {
			const response = await invoke(
				mount(lookup, pending),
				"GET /consent",
				"html",
			);
			assert.equal(response.statusCode, 200);
			const html = (String(response.body)).replace(/<\/?bdi>/gu, "");
			const expected = { one: "Spotify · Work Listening", same: "Spotify · Account 1", lookalike: "Spotify · Account 1", throws: "Spotify" }[scenario];
			assert.deepEqual(Object.values(accountLines(html)), [expected], scenario);
			assertNoFullAccountId(html, ["cin_spotify_1", "cin_spotify_2"], scenario);
		}
	}
});

test("default frozen continuous review distinguishes omitted, null and dated expiry", async () => {
	for (const expiry of [undefined, null, "2027-01-02T12:00:00Z"]) {
		const pending = structuredClone(PENDING);
		assert.ok(pending.review?.version === "reference.approval-review.v1");
		pending.review.access_mode = "continuous";
		if (expiry === undefined)
			Reflect.deleteProperty(pending.review, "expires_at");
		else pending.review.expires_at = expiry;
		const response = await invoke(
			mount(undefined, pending),
			"GET /consent",
			"html",
		);
		const duration = String(response.body).replace(/<\/?bdi>/gu, "").match(
			/<section class="hosted-ui-consent-duration[\s\S]*?<\/section>/,
		)?.[0];
		assert.ok(duration);
    assert.doesNotMatch(duration, /class="hosted-ui-warning"/);
    assert.ok(duration.includes(approvalDuration("continuous", expiry)));
	}
});

test("default legacy continuous request does not infer a known expiry", async () => {
	const pending = structuredClone(SINGLE_PENDING);
	assert.ok(pending.request.selection);
	pending.request.selection.access_mode = "continuous";
	const response = await invoke(
		mount(undefined, pending),
		"GET /consent",
		"html",
	);
	const duration = String(response.body).replace(/<\/?bdi>/gu, "").match(
		/<section class="hosted-ui-consent-duration[\s\S]*?<\/section>/,
	)?.[0];
	assert.ok(duration);
  assert.doesNotMatch(duration, /class="hosted-ui-warning"/);
  assert.ok(duration.includes(approvalDuration("continuous")));
});

test("default frozen source label requires an exact declaration on storage hits and scanned matches", async () => {
	for (const declaration of [
		undefined,
		{ source: {} },
		{ source: { id: "other-source" } },
	]) {
		for (const hasMatch of [false, true]) {
			const caps = {
				canonicalConnectorKey: (id: string) => id,
				getConnectorManifest: async (id: string) =>
					id === "spotify"
						? {
								display_name: "Wrong storage label",
								source_declaration: declaration,
							}
						: {
								display_name: "Verified provider",
								source_declaration: { source: { id: "spotify", kind: "connector" } },
							},
				listRegisteredConnectorIds: async () =>
					hasMatch ? ["spotify", "declared-storage"] : ["spotify"],
				listActiveBindingsForGrant: async () => [],
			} as unknown as Parameters<typeof createConsentSourceNameLookup>[0];
			const response = await invoke(
				mount(createConsentSourceNameLookup(caps)),
				"GET /consent",
				"html",
			);
			const html = (String(response.body)).replace(/<\/?bdi>/gu, "");
			assert.doesNotMatch(html, /Wrong storage label/);
			assert.doesNotMatch(html, /Verified provider/);
			assert.match(html, /Spotify/);
			assertNoFullAccountId(html, ["cin_spotify_1"]);
		}
	}
});

test("a manifest names a frozen source only when both id and kind match", async () => {
	for (const declaredKind of ["connector", "provider_native"]) {
		const caps = {
			canonicalConnectorKey: (id: string) => id,
			getConnectorManifest: async () => ({
				name: "Payments connector",
				display_name: "Payments connector",
				source_declaration: {
					source: { id: "https://example.test/payments", kind: declaredKind },
				},
			}),
			listRegisteredConnectorIds: async () => ["payments"],
			listActiveBindingsForOwner: async () => [],
			projectBindingForWire: () => ({}),
		} as unknown as Parameters<typeof createConsentSourceNameLookup>[0];
		const rawLookup = createConsentSourceNameLookup(caps);
		const lookup = (source: Parameters<typeof rawLookup>[0]) => rawLookup(source, "owner_local");
		const named = await lookup({
			connectorId: "https://example.test/payments",
			connectionId: null,
			matchSourceDeclaration: true,
			sourceKind: "provider_native",
		});
		const text = typeof named === "string" ? named : (named?.name ?? null);
		if (declaredKind === "provider_native") assert.match(String(text), /Payments connector/);
		else assert.equal(text, null);
		// The batch page passes the kind without asking for a search of other manifests.
		const batchNamed = await lookup({
			connectorId: "https://example.test/payments",
			connectionId: null,
			sourceKind: "provider_native",
		});
		const batchText = typeof batchNamed === "string" ? batchNamed : (batchNamed?.name ?? null);
		if (declaredKind === "provider_native") assert.match(String(batchText), /Payments connector/);
		else assert.equal(batchText, null);
	}
});

 test("batch final rows of the same service are told apart as the console tells them apart", async () => {
  const pending = structuredClone(PENDING);
  pending.batch = true;
  pending.review = {...structuredClone(REVIEW), version:"reference.batch-approval-review.v1", approved_source_indexes:[0,1], source_narrowing:{}, sources:[0,1].map(index=>({...structuredClone(REVIEW),index,resolved_streams:[{name:"saved_tracks",fields:[],instance_ids:[`account-${index}`]}]}))} as unknown as NonNullable<PendingGrant["review"]>;
  const {renderPendingGrantConsentHtml} = await import("../server/routes/as-consent-ui-helpers.ts");
  const html = (renderPendingGrantConsentHtml(pending,"request-uri",null,"csrf","DataConnect",consentUi,[{name:"Spotify",presentationName:"Spotify · Account 1"},{name:"Spotify",presentationName:"Spotify · Account 2"}])).replace(/<\/?bdi>/gu, "");
  const rows = [...html.matchAll(/<bdi data-approval-reviewed-source-name>([^<]*)</gu)].map(row => row[1]);
  assert.deepEqual(rows, ["Spotify · Account 1", "Spotify · Account 2"]);
 });

 test("missing display projections always pass a frozen source-name fallback", async () => {
  const {resolvePendingSourceNames} = await import("../server/routes/as-consent-ui-helpers.ts");
  const single = structuredClone(SINGLE_PENDING);
  const reviewed = structuredClone(PENDING);
  const batch = {...structuredClone(SINGLE_PENDING),batch:true,cards:[{index:0,source:{id:"spotify",kind:"connector"},resolvedStreams:[{name:"saved_tracks",instance_ids:["account"]}]}]};
  const reviewedBatch = {...batch,review:{...structuredClone(REVIEW),version:"reference.batch-approval-review.v1",sources:[{...structuredClone(REVIEW),index:0}],source_narrowing:{},approved_source_indexes:[0]}} as unknown as PendingGrant;
  for (const pending of [single,reviewed,batch,reviewedBatch]) {
   const names=await resolvePendingSourceNames(pending,async input => input.consentSourceName || "Live catalog name","owner_local");
   assert.deepEqual(names,["Spotify"]);
  }
 });

test("legacy continuous requests do not promise an unknown expiry", async () => {
 const {renderPendingGrantConsentHtml}=await import("../server/routes/as-consent-ui-helpers.ts");
 const pending=structuredClone(SINGLE_PENDING);
 pending.request.selection!.access_mode="continuous";
 const html=(renderPendingGrantConsentHtml(pending,"request-uri",null,"csrf","DataConnect",consentUi)).replace(/<\/?bdi>/gu, "");
 assert.doesNotMatch(html,/until you remove it/);
 assert.ok(html.includes(approvalDuration("continuous")));
});

test("review name lookup reads accounts under the canonical storage key", async () => {
 const sourceId="https://registry.pdpp.dev/connectors/amazon";
 const seen:string[]=[];
 const caps={canonicalConnectorKey:(id:string)=>id===sourceId?"amazon":id,
 getConnectorManifest:async()=>({connector_id:sourceId,display_name:"Live catalog name",source_declaration:{source:{id:sourceId,kind:"connector"}}}),
 listActiveBindingsForGrant:async({connectorId}:{connectorId:string})=>{seen.push(connectorId);return connectorId==="amazon"?[{connectorInstanceId:"account"}]:[];},
 projectBindingForWire:()=>({connection_id:"account",display_name:"Amazon - owner@example.com"}),listRegisteredConnectorIds:async()=>["amazon"]} as unknown as Parameters<typeof createConsentSourceNameLookup>[0];
 const result=await createConsentSourceNameLookup(caps)({connectorId:sourceId,connectionId:"account",consentSourceName:"Amazon",matchSourceDeclaration:true,sourceKind:"connector"},"owner");
 assert.deepEqual(seen,["amazon"]);
 assert.equal(typeof result==="object"?result?.name:result,"Amazon · owner@example.com");
});

test("the retained service name formats account labels only on a frozen review", async () => {
 const sourceId = "spotify";
 const retained = "Listening archive";
 const caps = {
  canonicalConnectorKey: (id: string) => id,
  getConnectorManifest: async () => ({
   display_name: "Current catalog name",
   source_declaration: { source: { id: sourceId, kind: "connector" } },
  }),
  listActiveBindingsForGrant: async () => [{ connectorInstanceId: "cin_spotify_1" }],
  projectBindingForWire: () => ({
   connection_id: "cin_spotify_1",
   display_name: `${retained} - Household`,
  }),
 } as unknown as Parameters<typeof createConsentSourceNameLookup>[0];
 const lookup = createConsentSourceNameLookup(caps);
 const consentDisplay = { sourceName: retained, streamLabels: {}, allStreamsCount: null };
 const names = await Promise.all([SINGLE_PENDING, PENDING].map(pending =>
  resolvePendingSourceNames({ ...pending, consentDisplay }, lookup, "owner_local")));
 const presentation = names.map(([name]) => typeof name === "object" ? name?.presentationName : undefined);
 assert.deepEqual(presentation, ["Current catalog name · Household", "Listening archive · Household"]);
});

test("final review uses plain check marks and a required associated confirmation", async () => {
 const {renderPendingGrantConsentHtml}=await import("../server/routes/as-consent-ui-helpers.ts");
 const pending=structuredClone(PENDING);
 pending.batch=true;
 pending.review={...structuredClone(REVIEW),version:"reference.batch-approval-review.v1",approved_source_indexes:[0],source_narrowing:{},sources:[{...structuredClone(REVIEW),index:0}]} as unknown as NonNullable<PendingGrant["review"]>;
 pending.request.client={client_id:"example",client_display:{name:"ChatGPT"}};
 if(pending.review) pending.review.client={client_id:"example",registration_mode:"pre_registered",client_display:{name:"ChatGPT"}};
 const html=(renderPendingGrantConsentHtml(pending,"request-uri",null,"csrf","DataConnect",consentUi,["Spotify · owner@example.com"])).replace(/<\/?bdi>/gu, "");
 assert.match(html,/hosted-ui-reviewed-check/);
 assert.doesNotMatch(html,/type="checkbox" checked disabled/);
 assert.match(html,/<input form="hosted-ui-final-review" type="checkbox" name="confirm_reviewed_decision" value="1" required/);
 assert.match(html,/class="hosted-ui-client-monogram"[^>]*>CH<\/span>/);
 assert.doesNotMatch(html,/class="hosted-ui-client-mark"|data:image\/svg/);
 assert.doesNotMatch(html,/App website ·/);
 assert.ok(html.includes(unverifiedAppWarning));
 assert.doesNotMatch(html,/data-approval-address>[^<]*not verified/i);
 assert.match(html,/Spotify[\s\S]*owner@example.com/);
});

test("single final approve requires browser confirmation while deny stays independent", async () => {
 const {createRequire}=await import("node:module");
 type Form = {checkValidity():boolean;querySelectorAll(selector:string):Array<{getAttribute(name:string):string|null}>};
 type Tick = {form:Form|null;checked:boolean};
 const {JSDOM}=createRequire(import.meta.url)("jsdom") as {JSDOM:new(html:string)=>{window:{document:{querySelector<T>(selector:string):T|null};close():void}}};
 const {renderPendingGrantConsentHtml}=await import("../server/routes/as-consent-ui-helpers.ts");
 const realUi={...consentUi,renderActionRow:(actions:Parameters<ConsentUiRenderer["renderActionRow"]>[0])=>actions.map(a=>"href" in a?`<a href="${a.href}">${a.label}</a>`:`<form action="${a.action}">${a.hidden.map(h=>`<input type="hidden" name="${h.name}" value="${h.value}">`).join("")}<button>${a.label}</button></form>`).join("")};
 const dom=new JSDOM(renderPendingGrantConsentHtml(PENDING,"request-uri",null,"csrf","DataConnect",realUi,["Spotify"]));
 try {
  const doc=dom.window.document,allow=doc.querySelector<Form>('form[action="/consent/approve"]')!,deny=doc.querySelector<Form>('form[action="/consent/deny"]')!;
  assert.ok(allow);assert.equal(allow.checkValidity(),false);
  const tick=doc.querySelector<Tick>('[name="confirm_reviewed_decision"]')!;
  assert.equal(tick.form,allow);assert.equal(deny.checkValidity(),true);
  tick.checked=true;assert.equal(allow.checkValidity(),true);
  assert.deepEqual([...allow.querySelectorAll('input[type="hidden"]')].map(e=>[e.getAttribute("name"),e.getAttribute("value")]),[["approval_review_revision","review-revision"],["request_uri","request-uri"]]);
 } finally {dom.window.close();}
});


test("Allow is greyed with its reason directly above the buttons until the confirmation is ticked", async () => {
 const {createRequire}=await import("node:module");
 type El = {disabled:boolean;hidden:boolean;checked:boolean;textContent:string|null;nextElementSibling:El|null;tagName:string;querySelector(selector:string):El|null;dispatchEvent(event:unknown):boolean};
 type Win = {document:{readyState:string;querySelector(selector:string):El|null};addEventListener(type:string,listener:()=>void):void;dispatchEvent(event:unknown):boolean;Event:new(type:string,options:{bubbles:boolean})=>unknown;close():void};
 const {JSDOM}=createRequire(import.meta.url)("jsdom") as {JSDOM:new(html:string,options:{runScripts:string})=>{window:Win}};
 const {renderPendingGrantConsentHtml}=await import("../server/routes/as-consent-ui-helpers.ts");
 const realUi={...consentUi,renderActionRow:(actions:Parameters<ConsentUiRenderer["renderActionRow"]>[0])=>actions.map(a=>"href" in a?`<a href="${a.href}">${a.label}</a>`:`<form action="${a.action}"><button>${a.label}</button></form>`).join("")};
 const {window}=new JSDOM(renderPendingGrantConsentHtml(PENDING,"request-uri",null,"csrf","DataConnect",realUi,["Spotify"]),{runScripts:"dangerously"});
 try {
  const doc=window.document;
  // The page wires Allow once it has been read in full.
  if (doc.readyState!=="complete") await new Promise<void>(resolve=>window.addEventListener("load",resolve));
  const allow=doc.querySelector('#hosted-ui-final-review button[type="submit"]')!;
  const tick=doc.querySelector('[name="confirm_reviewed_decision"]')!;
  const reason=doc.querySelector("[data-approval-confirm-reason]")!;
  assert.equal(allow.disabled,true,"unticked: Allow cannot be pressed");
  assert.equal(reason.hidden,false);
  assert.equal(reason.textContent,approvalConfirmFirst);
  assert.equal(reason.tagName,"P");
  assert.equal(reason.querySelector("a"),null,"the reason is not a link");
  assert.equal(reason.nextElementSibling?.querySelector('button[type="submit"]'),allow,"the reason sits directly above the buttons");
  tick.checked=true;tick.dispatchEvent(new window.Event("change",{bubbles:true}));
  assert.equal(allow.disabled,false,"ticked: Allow can be pressed");
  assert.equal(reason.hidden,true);
  tick.checked=false;tick.dispatchEvent(new window.Event("change",{bubbles:true}));
  assert.equal(allow.disabled,true,"unticked again: Allow is greyed again");
  assert.equal(reason.hidden,false);
  // Back restores the tick after the page's own script has run, and sends no change event.
  tick.checked=true;window.dispatchEvent(new window.Event("pageshow",{bubbles:false}));
  assert.equal(allow.disabled,false,"back on the page with the box still ticked: Allow can be pressed");
  assert.equal(reason.hidden,true);
 } finally {window.close();}
});

test("on a request page Allow waits for the person's tick too, and the tick is a field of the form Allow submits", async () => {
 const {createRequire}=await import("node:module");
 type El = {disabled:boolean;hidden:boolean;checked:boolean;form:{id:string}|null;dispatchEvent(event:unknown):boolean};
 type Win = {document:{readyState:string;querySelector(selector:string):El|null};addEventListener(type:string,listener:()=>void):void;Event:new(type:string,options:{bubbles:boolean})=>unknown;close():void};
 const {JSDOM}=createRequire(import.meta.url)("jsdom") as {JSDOM:new(html:string,options:{runScripts:string})=>{window:Win}};
 const {renderPendingGrantConsentHtml}=await import("../server/routes/as-consent-ui-helpers.ts");
 const realUi={...consentUi,renderActionRow:(actions:Parameters<ConsentUiRenderer["renderActionRow"]>[0])=>actions.map(a=>"href" in a?`<a href="${a.href}">${a.label}</a>`:`<form action="${a.action}"><button>${a.label}</button></form>`).join("")};
 const single=Object.fromEntries(Object.entries(structuredClone(PENDING)).filter(([key])=>key!=="review"&&key!=="reviewRevision"));
 const batch={
  batch:true,
  request:{client:{client_id:"example-client",client_display:{name:"Example App"}},selection:{}},
  cards:[{index:0,resolvedStreams:[{name:"saved_tracks"}],source:{id:"source-a",kind:"connector"}}],
 };
 for (const [label,pending,formId] of [["one data source",single,"hosted-ui-request-allow"],["several data sources",batch,"hosted-ui-batch-per-source-form"]] as const) {
  const {window}=new JSDOM(renderPendingGrantConsentHtml(pending as never,"request-uri",null,"csrf","DataConnect",realUi,["Spotify"]),{runScripts:"dangerously"});
  try {
   const doc=window.document;
   if (doc.readyState!=="complete") await new Promise<void>(resolve=>window.addEventListener("load",resolve));
   const tick=doc.querySelector(`[name="confirm_reviewed_decision"]`)!;
   const allow=doc.querySelector(`button[type="submit"][data-variant="primary"]`)!;
   const reason=doc.querySelector("[data-approval-confirm-reason]")!;
   assert.equal(tick.form?.id,formId,`${label}: the tick is a field of the form Allow submits`);
   assert.equal(allow.disabled,true,`${label}: unticked, Allow cannot be pressed`);
   assert.equal(reason.hidden,false,`${label}: the reason shows while Allow is off`);
   tick.checked=true;tick.dispatchEvent(new window.Event("change",{bubbles:true}));
   assert.equal(allow.disabled,false,`${label}: ticked, Allow can be pressed`);
   assert.equal(reason.hidden,true,`${label}: the reason goes with the grey`);
   tick.checked=false;tick.dispatchEvent(new window.Event("change",{bubbles:true}));
   assert.equal(allow.disabled,true,`${label}: unticked again, Allow is grey again`);
  } finally {window.close();}
 }
});

test("legacy stored training affirmation loads without offering or claiming training authority", async () => {
  const pending = structuredClone(PENDING);
  assert.ok(pending.review);
  if ("ai_training_consented" in pending.review) pending.review.ai_training_consented = true;
  if ("purpose_code" in pending.review) pending.review.purpose_code = "https://pdpp.dev/purpose/ai_training";
  const response = await invoke(mount(undefined, pending), "GET /consent", "html");
  assert.equal(response.statusCode, 200);
  assert.doesNotMatch(String(response.body), /I explicitly agree to AI training use|This app will use your data for AI training|AI training consent/);
});

const BATCH_RISK = {
	continuous_access_count: 0,
	no_field_projection_count: 2,
	no_time_bound_count: 1,
	sensitive_source_count: 0,
	source_count: 3,
	total_stream_count: 5,
};

async function renderBatchRisk(
	cumulativeRisk: PendingGrant["cumulativeRisk"] | undefined,
): Promise<string> {
	const { renderPendingGrantConsentHtml } = await import(
		"../server/routes/as-consent-ui-helpers.ts"
	);
	const pending = {
		...structuredClone(SINGLE_PENDING),
		batch: true,
		cards: [
			{
				index: 0,
				resolvedStreams: [{ name: "saved_tracks" }],
				source: { id: "spotify", kind: "connector" },
			},
		],
		cumulativeRisk,
	} as unknown as PendingGrant;
	return renderPendingGrantConsentHtml(
		pending,
		"request-uri",
		null,
		"csrf",
		"DataConnect",
		consentUi,
		["Spotify"],
	);
}

test("batch consent says the risk summary is missing instead of showing zeros", async () => {
	for (const missing of [null, undefined, {}, { source_count: 1 }]) {
		const html = await renderBatchRisk(missing);
		assert.match(html, /Cumulative access across this request/);
		assert.match(
			html,
			/The risk summary could not be calculated for this request\./,
		);
		assert.doesNotMatch(html, /Sensitive sources|Sources in this request/);
		assert.match(html, /\/consent\/approve|\/consent\/deny|<button>/);
	}
});

test("batch consent shows real counts, including a real zero", async () => {
	const html = await renderBatchRisk(BATCH_RISK);
	assert.doesNotMatch(html, /could not be calculated/);
	assert.match(
		html,
		/<dt>Sources in this request<\/dt><dd>3<\/dd><dt>Sensitive sources<\/dt><dd>0<\/dd><dt>Continuous-access sources<\/dt><dd>0<\/dd><dt>Sources with no time bound<\/dt><dd>1<\/dd><dt>Sources without field projection<\/dt><dd>2<\/dd><dt>Total types of data<\/dt><dd>5<\/dd>/,
	);
});

test("both single-source pages show the five facts before Allow", async () => {
  for (const pending of [SINGLE_PENDING, PENDING]) {
    const client = { client_display: { name: "Listening Tools" }, client_id: "listening_tools", registration_mode: "dynamic" };
    const request = { ...pending.request, client, selection: { ...pending.request.selection, access_mode: "single_use" } };
    const review = pending.review?.version === "reference.approval-review.v1"
      ? { ...pending.review, access_mode: "single_use", client }
      : null;
    const response = await invoke(mount(async () => "Spotify · Personal listening", { ...pending, request, review }), "GET /consent", "html");
    const before = String(response.body).replace(/<details\b[\s\S]*?<\/details>/gu, "").split(/<button[^>]*>Allow<\/button>/u);
    assert.equal(before.length, 2);
    const visible = before[0]!.replace(/<[^>]*>/gu, " ");
    for (const word of [approvalLabels.read, approvalLabels.duration, approvalLabels.after, approvalDuration("single_use"), approvalCopies("This app"), unverifiedAppWarning]) {
      assert.ok(visible.includes(word), word);
    }
    for (const fact of [/Listening Tools/, /Spotify/, /Saved tracks/i, /may keep what it has already read/]) {
      assert.match(visible, fact, `${review ? "final" : "first"} review: ${fact}`);
    }
  }
});


test("both multi-source Allow controls follow the app, accounts, chosen types, duration and copies", async () => {
  const client = { client_display: { name: "Listening Tools" }, client_id: "listening_tools", registration_mode: "dynamic" };
  const firstStream = { name: "saved_tracks", fields: ["artist"], instance_ids: ["first-account"], resources: ["record-1"], time_constraint: { field: "saved_at", since: "2026-01-01" } };
  const secondStream = { name: "playlists", fields: [], instance_ids: ["second-account"] };
  const source = { ...REVIEW, access_mode: "continuous", client };
  const entries = [firstStream, secondStream].map((stream, index) => ({ ...source, index, resolved_streams: [stream] }));
  const cards = entries.map(entry => ({ access_mode: entry.access_mode, index: entry.index, resolvedStreams: entry.resolved_streams, source: entry.source }));
  const frozen = {
    ...source,
    access_mode: "continuous",
    approved_source_indexes: [0, 1],
    expires_at: "2026-08-11T12:10:00.000Z",
    parent_package_id: null,
    source_narrowing: {},
    sources: entries,
    version: "reference.batch-approval-review.v1",
  } as NonNullable<PendingGrant["review"]>;
  for (const final of [false, true]) {
    const pending: PendingGrant = {
      batch: true,
      cards,
      request: { client },
      review: final ? frozen : null,
      reviewRevision: final ? "review-revision" : null,
    };
    const response = await invoke(mount(async ({ connectionId }) => connectionId === "first-account"
      ? "Spotify · Personal" : "Spotify · Work", pending), "GET /consent", "html");
    const visible = String(response.body).split(/<button[^>]*>Allow<\/button>/u)[0]!
      .replace(/<details\b[\s\S]*?<\/details>/gu, "").replace(/<[^>]*>/gu, " ");
    const expected = [client.client_display.name, approvalLabels.duration,
      approvalDuration("continuous", final ? frozen.expires_at : null), approvalLabels.after, approvalCopies("This app"),
      // #1769: the initial page's one source list is "Choose data sources" (types under each source);
      // the final reviewed page still heads that list with approvalLabels.read ("What it can read").
      final ? approvalLabels.read : "Choose data sources", "Spotify", "Personal", "Saved tracks",
      "Fields: Artist", "1 specific record", "Jan\u00a01,\u00a02026", "Work", "Playlists"];
    let previous = -1;
    for (const fact of expected) {
      const position = visible.indexOf(fact, previous + 1);
      assert.ok(position > previous, `${final ? "final" : "initial"} approval: missing or out of order: ${fact}`);
      previous = position;
    }
  }
});


test("the staged batch summary updates mixed durations and retention after excluding a source", async () => {
  const { createRequire } = await import("node:module");
  interface ElementLike {
    checked: boolean;
    hidden: boolean;
    textContent: string;
    dispatchEvent(event: unknown): void;
  }
  type TestWindow = {
    document: { querySelector(selector: string): ElementLike | null; querySelectorAll(selector: string): ElementLike[] };
    Event: new (type: string, options: { bubbles: boolean }) => unknown;
    close(): void;
  };
  const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
    JSDOM: new (html: string, options: { runScripts: string }) => { window: TestWindow };
  };
  const pending: PendingGrant = {
    batch: true,
    cards: [
      { index: 0, access_mode: "single_use", resolvedStreams: [{ name: "saved_tracks" }], source: REVIEW.source },
      { index: 1, access_mode: "continuous", resolvedStreams: [{ name: "playlists" }], source: REVIEW.source, retention: { max_duration: "P30D", on_expiry: "delete" } },
    ],
    request: { client: { client_display: { name: "Listening Tools" } } },
  };
  const { renderPendingGrantConsentHtml } = await import("../server/routes/as-consent-ui-helpers.ts");
  const { window } = new JSDOM(renderPendingGrantConsentHtml(pending, "request-uri", null, "csrf", "DataConnect", consentUi, ["Personal", "Work"]), { runScripts: "dangerously" });
  try {
    const kept = Array.from(window.document.querySelectorAll('[data-approval-source-fact="0"]'));
    const removed = Array.from(window.document.querySelectorAll('[data-approval-source-fact="1"]'));
    assert.ok(kept.some(fact => fact.textContent.includes(approvalDuration("single_use"))));
    assert.ok(removed.some(fact => fact.textContent.includes("Until you remove it.")));
    assert.ok(removed.some(fact => fact.textContent.includes("promises to delete")));
    assert.ok(removed.every(fact => !fact.hidden));

    const control = window.document.querySelector('[name="approved_source_indexes"][value="1"]');
    assert.ok(control);
    control.checked = false;
    control.dispatchEvent(new window.Event("change", { bubbles: true }));
    assert.ok(kept.every(fact => !fact.hidden));
    assert.ok(removed.every(fact => fact.hidden));
    assert.equal(window.document.querySelector('[data-approval-source="1"]')?.hidden, true);
  } finally {
    window.close();
  }
});

test("the server page states the app's purpose as the console does, falling back to its purpose code", async () => {
  const { renderPendingGrantConsentHtml } = await import("../server/routes/as-consent-ui-helpers.ts");
  // The client is not verified, so the purpose sentence says "This app", as the headline says "An app".
  const app = "This app";
  const coded = structuredClone(PENDING);
  const described = structuredClone(PENDING);
  assert.ok(coded.review?.version === "reference.approval-review.v1" && described.review?.version === "reference.approval-review.v1");
  coded.review.purpose_code = "https://pdpp.dev/purpose/personalization";
  described.review.purpose_description = "Plan your week.";
  const facts = (pending: PendingGrant) => {
    const html = renderPendingGrantConsentHtml(pending, "request-uri", null, "csrf", "DataConnect", consentUi, ["Spotify"]).replace(/<\/?bdi>/gu, "");
    return html.slice(html.indexOf("hosted-ui-consent-identity"), html.indexOf("hosted-ui-consent-kinds"));
  };
  // Inside "Who is asking", after the trust line and the warning, as on the console screen.
  assert.ok(facts(coded).includes(`<p class="pdpp-caption">${app} says it wants your data to personalize what it shows you.</p>`), facts(coded));
  assert.doesNotMatch(facts(coded), /https:\/\/pdpp\.dev\/purpose/);
  assert.doesNotMatch(facts(PENDING), /says it wants your data|says: |data_access/);
  assert.ok(facts(described).includes(`<p class="pdpp-caption">${approvalPurpose(app, "Plan your week.")}</p>`), facts(described));
  assert.doesNotMatch(facts(described), /data_access|It says it will/);
  assert.doesNotMatch(facts(described), /example-client says/, "the claimed name is not the subject of the purpose sentence");
});

test("a source carrying no connection id is emitted with a null id, never a positional or first-account id", () => {
	const accounts = consentDisplayAccounts([
		{ name: "Spotify", accountLabel: "Backup" },
		"Spotify",
		{ name: "Spotify", accountLabel: "Primary", connectionId: "cin_primary" },
		null,
	]);
	assert.deepEqual(
		accounts?.map((account) => account.connectionId),
		[null, null, "cin_primary", null],
	);
	assert.equal(consentDisplayAccounts(undefined), undefined);
});
