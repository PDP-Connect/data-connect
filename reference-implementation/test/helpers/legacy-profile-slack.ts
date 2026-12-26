// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Executes the COMPILED Slack connector profiles through the real runtime as a
 * developer-local source keyed `slack`, against a legacy-upgraded registration,
 * with no network.
 *
 * What is real: the connector bundles (esbuild of data-connectors sources, see
 * fixtures/legacy-profiles/build-local-source.mjs), the local-source add/select
 * routes, the controller run path and child process, the connector protocol,
 * ingest, state, owner reads, and PAR/consent-issued client grants.
 *
 * What is replaced, and why:
 * - slackdump: `slackdump-stub.mjs`, which replays a CONSTRUCTED archive (there is no
 *   recorded real slackdump archive in data-connectors).
 * - slack.com Web API: the connector hard-codes `https://slack.com/api/`, so the base
 *   URL cannot be redirected to a local mock. `child-net-shim.mjs` (NODE_OPTIONS preload
 *   in the connector child only) answers those four methods with constructed fixtures
 *   and refuses every other non-loopback connection.
 * - Credentials: syntactically valid fakes, supplied through the connection-scoped run
 *   env resolver.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

import { resolveActiveInstallFirstConnectorPath } from "../../runtime/controller.ts";
import {
	createConnectorInstallService,
	createFileConnectorInstallStore,
} from "../../server/connector-install/index.ts";
import { createFileLocalConnectorSourceStore } from "../../server/connector-install/local-source.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "../fixtures/demo-clients.ts";
import {
	fetchJson,
	type LegacyBackend,
	type LegacyUrls,
	type Row,
	type TestServer,
} from "./legacy-upgrade.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const SLACK_PROFILE_FIXTURES = join(
	HERE,
	"..",
	"fixtures",
	"legacy-profiles",
	"slack",
);
const UPGRADE_FIXTURES = join(HERE, "..", "fixtures", "legacy-upgrade");

/** Pinned compiled bundles: sha256 of the decompressed `dist/collection-profile.mjs`. */
export const SLACK_BUNDLES = {
	legacy: {
		// data-connectors 21e0386d7be16fbaae6e3a4de03d9db84860729f, the revision of the c82718d4 image's vendored
		// tarball. The live image's shipped compiled connectors/slack/index.js (and the rest of connectors/slack/* and
		// manifests/slack.json) equal that tarball's (image sha256:11b82170559cd6f04ff4e32ba073a146121909f75c2c7e15a0993344ce8ebe1f),
		// and this bundle is built from that same source revision with its own pnpm install --frozen-lockfile. Its slack manifest is
		// byte-identical to fixtures/legacy-upgrade/slack.json (0.6.0). 97536ad49 differs only by a 5-line
		// observeProgress() call in runSlackdump.
		file: "slack-0.6.0-21e0386d7b.collection-profile.mjs.gz",
		manifest: "slack.json",
		sha256: "77f51a36da77e96b92b6d6ebd97b0c166ac00349c2c0509952436676eda08655",
	},
	v071: {
		// data-connectors 861be44d48 (origin/main at build time, descends from 2afb7109), manifest 0.7.1.
		file: "slack-0.7.1-861be44d48.collection-profile.mjs.gz",
		manifest: "slack-0.7.1.json",
		sha256: "d1be528ba5a175e1a0cfb9b4d9afe9b89e18fa891364536ef5e1698edc86a968",
	},
} as const;

export const SLACK_INSTANCE = "cin_slack_legacy";
export const FAKE_CREDENTIALS = {
	SLACK_COOKIE: "xoxd-0000000000000000000000000000fake",
	SLACK_TOKEN: "xoxc-0000000000-0000000000-0000000000-0000000000000000fake",
	SLACK_WORKSPACE: "acme",
} as const;

/** Ambient variables the child environment policy would pass through (reserved platform keys); tests start without them. */
export const AMBIENT_CHILD_ENV = [
	"PDPP_CAPTURE_FIXTURES",
	"PDPP_CAPTURE_ON_FAILURE",
	"PDPP_CAPTURE_ROOT_DIR",
	"PDPP_CAPTURE_ARIA_DEPTH",
	"PDPP_DB_PATH",
	"PDPP_TRACE",
] as const;

export type SourceKind = keyof typeof SLACK_BUNDLES;

/**
 * Lays out `<parent>/slack/{profile,dist}` and `<parent>/config/slackdump-api-config.toml`.
 * The bundle resolves `new URL("../../config/slackdump-api-config.toml", import.meta.url)` to
 * the latter, i.e. a `config` directory beside the source root.
 */
/**
 * Each bundle ships its provenance (source repo, revision, build command, source inventory, third-party
 * packages) and the licence texts of what it bundles, as in the ical artifact precedent. Checks they match the bundle.
 */
export function assertBundleProvenance(
	profilesDir: string,
	bundleFile: string,
	sha256: string,
): void {
	const dir = join(
		profilesDir,
		bundleFile.replace(/\.collection-profile\.mjs\.gz$/, ""),
	);
	const provenance = JSON.parse(
		readFileSync(join(dir, "provenance.json"), "utf8"),
	);
	assert.equal(
		provenance.bundle_sha256,
		`sha256:${sha256}`,
		`${bundleFile}: provenance matches the bundle`,
	);
	assert.match(provenance.source.revision, /^[0-9a-f]{40}$/);
	assert.ok(provenance.source_inventory.length > 0 && provenance.build_command);
	const notice = readFileSync(join(dir, "licenses", "NOTICE"), "utf8");
	for (const pkg of provenance.third_party_packages) {
		assert.ok(
			notice.includes(`${pkg.name}@${pkg.version}`),
			`NOTICE covers ${pkg.name}`,
		);
	}
	assert.ok(
		readFileSync(join(dir, "licenses", "LICENSE"), "utf8").includes(
			"Apache License",
		),
	);
}

export function materializeSlackSource(
	parent: string,
	kind: SourceKind,
): string {
	const bundle = SLACK_BUNDLES[kind];
	const code = gunzipSync(
		readFileSync(join(SLACK_PROFILE_FIXTURES, bundle.file)),
	);
	assert.equal(
		createHash("sha256").update(code).digest("hex"),
		bundle.sha256,
		`${bundle.file} matches its pinned hash`,
	);
	assertBundleProvenance(SLACK_PROFILE_FIXTURES, bundle.file, bundle.sha256);
	const root = join(parent, "slack");
	mkdirSync(join(root, "profile"), { recursive: true });
	mkdirSync(join(root, "dist"), { recursive: true });
	mkdirSync(join(parent, "config"), { recursive: true });
	copyFileSync(
		join(UPGRADE_FIXTURES, bundle.manifest),
		join(root, "profile", "collection-profile.json"),
	);
	writeFileSync(join(root, "dist", "collection-profile.mjs"), code);
	copyFileSync(
		join(SLACK_PROFILE_FIXTURES, "slackdump-api-config.toml"),
		join(parent, "config", "slackdump-api-config.toml"),
	);
	return root;
}

export interface SlackRunHarness {
	readonly dir: string;
	readonly localStore: ReturnType<typeof createFileLocalConnectorSourceStore>;
	readonly serverOptions: Record<string, unknown>;
	readonly service: ReturnType<typeof createConnectorInstallService>;
	restore(): void;
	setNetMode(mode: "deny" | "fixture"): void;
	stubLog(): Row[];
	shimLog(): Row[];
}

function jsonl(path: string): Row[] {
	try {
		return readFileSync(path, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Row);
	} catch {
		return [];
	}
}

/** Process-env and server options that route a run through the stub and the shim. */
export function createSlackRunHarness(
	dir: string,
	registerManifest: (manifest: Row) => Promise<unknown>,
): SlackRunHarness {
	const dataDir = join(dir, "data");
	const artifactRoot = join(dir, "artifacts");
	mkdirSync(artifactRoot, { recursive: true });
	const saved = new Map<string, string | undefined>();
	const setEnv = (key: string, value: string) => {
		if (!saved.has(key)) {
			saved.set(key, process.env[key]);
		}
		process.env[key] = value;
	};
	setEnv("PDPP_DATA_DIR", dataDir);
	setEnv("PDPP_CONNECTOR_ARTIFACT_ROOT", artifactRoot);
	setEnv("SLACKDUMP_BIN", join(SLACK_PROFILE_FIXTURES, "slackdump-stub.mjs"));
	// The same line that docker-compose.yml brings for this path.
	setEnv(
		"PDPP_CONNECTOR_ENVIRONMENT_POLICY",
		JSON.stringify({
			bindings: [
				{
					connector_id: "slack",
					logical_key: "SLACKDUMP_BIN",
					source: { kind: "process_env", key: "SLACKDUMP_BIN" },
					target_key: "SLACKDUMP_BIN",
				},
			],
		}),
	);
	for (const name of AMBIENT_CHILD_ENV) {
		setEnv(name, "");
		delete process.env[name];
	}
	setEnv("TMPDIR", dir);
	rmSync(join(dir, "slackdump-stub.jsonl"), { force: true });
	rmSync(join(dir, "slack-net-shim.jsonl"), { force: true });
	let netMode: "deny" | "fixture" = "fixture";
	const localStore = createFileLocalConnectorSourceStore(dataDir);
	const installStore = createFileConnectorInstallStore(dataDir);
	const service = createConnectorInstallService({
		catalogLoader: async () => [],
		dataDir,
		localSourceStore: localStore,
		registerManifest: registerManifest as never,
		store: installStore,
	});
	const serverOptions = {
		connectionScopedRunEnvResolver: () => ({
			...FAKE_CREDENTIALS,
			NET_SHIM_MODE: netMode,
			NODE_OPTIONS: `--import=${pathToFileURL(join(SLACK_PROFILE_FIXTURES, "child-net-shim.mjs")).href}`,
		}),
		connectorPathResolver: (
			connectorId: string,
			manifest?: Record<string, unknown>,
		) =>
			resolveActiveInstallFirstConnectorPath(
				connectorId,
				manifest as never,
				undefined,
				localStore,
				installStore,
			),
		preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
		startClientEventDeliveryWorker: false,
	};
	return {
		dir,
		localStore,
		restore() {
			for (const [key, value] of saved) {
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
		},
		serverOptions,
		service,
		setNetMode(mode) {
			netMode = mode;
		},
		shimLog: () => jsonl(join(dir, "slack-net-shim.jsonl")),
		stubLog: () => jsonl(join(dir, "slackdump-stub.jsonl")),
	};
}

export function ownerHeaders(urls: LegacyUrls): Record<string, string> {
	return { Authorization: `Bearer ${urls.ownerToken}` };
}

function installAdminHeaders(urls: LegacyUrls): Record<string, string> {
	assert.ok(urls.installAdminHeaders, "connector install uses an admin session");
	return { ...urls.installAdminHeaders };
}

/** add + select a developer-local source under the stored key `slack`. */
export async function addAndSelectSlackSource(
	urls: LegacyUrls,
	sourceRoot: string,
): Promise<Row> {
	const owner = { ...installAdminHeaders(urls), "Content-Type": "application/json" };
	const added = await fetchJson(
		`${urls.rsUrl}/v1/owner/connector-install/local-sources/add`,
		{
			body: JSON.stringify({ source_path: sourceRoot }),
			headers: owner,
			method: "POST",
		},
	);
	assert.equal(added.status, 201, JSON.stringify(added.body));
	assert.equal(added.body.data.connector_key, "slack");
	const selected = await fetchJson(
		`${urls.rsUrl}/v1/owner/connector-install/local-sources/select`,
		{
			body: JSON.stringify({
				connector_key: "slack",
				source_id: added.body.data.source_id,
			}),
			headers: owner,
			method: "POST",
		},
	);
	assert.equal(selected.status, 200, JSON.stringify(selected.body));
	return added.body.data as Row;
}

export interface RunOutcome {
	readonly runId: string;
	readonly timeline: Row;
}

async function awaitWithin<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${message} within ${timeoutMs}ms`)), timeoutMs);
		}),
	]).finally(() => {
		if (timer) clearTimeout(timer);
	});
}

export async function runSlackSync(
	urls: LegacyUrls,
	server: Pick<TestServer, "controller">,
): Promise<RunOutcome> {
	const started = await fetchJson(
		`${urls.asUrl}/_ref/connections/${SLACK_INSTANCE}/run`,
		{ headers: installAdminHeaders(urls), method: "POST" },
	);
	assert.equal(started.status, 202, JSON.stringify(started.body));
	const runId = started.body.run_id as string;
	await awaitWithin(server.controller.awaitRun(runId), 90_000, `Slack run ${runId} did not reach terminal state`);
	const timeline = await fetchJson(
		`${urls.asUrl}/_ref/runs/${encodeURIComponent(runId)}/timeline`,
		{ headers: installAdminHeaders(urls) },
	);
	if (!timeline.body?.terminal_status) {
		throw new Error(`run ${runId} completed without a terminal timeline`);
	}
	return { runId, timeline: timeline.body as Row };
}

export async function readStream(
	urls: LegacyUrls,
	stream: string,
	token: string = urls.ownerToken,
	query = "",
): Promise<{
	body: { data?: Row[]; error?: { code?: string; message?: string } };
	status: number;
}> {
	return fetchJson(
		`${urls.rsUrl}/v1/streams/${stream}/records?connector_id=slack&connector_instance_id=${SLACK_INSTANCE}&limit=200${query}`,
		{ headers: { Authorization: `Bearer ${token}` } },
	);
}

export async function readState(urls: LegacyUrls): Promise<Row> {
	const state = await fetchJson(
		`${urls.rsUrl}/v1/state/slack?connector_instance_id=${SLACK_INSTANCE}`,
		{
			headers: ownerHeaders(urls),
		},
	);
	assert.equal(state.status, 200, JSON.stringify(state.body));
	return state.body as Row;
}

export async function seedLegacySlackRegistration(
	backend: LegacyBackend,
	legacyManifestJson: string,
): Promise<void> {
	await backend.insertConnector("slack", legacyManifestJson);
	await backend.instanceStore().upsert({
		connectorId: "slack",
		connectorInstanceId: SLACK_INSTANCE,
		createdAt: "2026-05-18T12:00:00.000Z",
		displayName: "Legacy Slack",
		ownerSubjectId: "owner_local",
		sourceBinding: { account_hint: "legacy" },
		sourceBindingKey: "legacy",
		sourceKind: "account",
		updatedAt: "2026-05-18T12:00:00.000Z",
	});
}

/** PAR -> consent review -> approve: the path the client-grant tests use. Returns the issued token. */
export async function mintClientGrant(
	urls: LegacyUrls,
	stream: string,
	fields: readonly string[],
): Promise<{ grant: Row; token: string }> {
	const clientId = "concert_recommendation_app";
	const sessionHeaders = installAdminHeaders(urls);
	const initiated = await fetchJson(`${urls.asUrl}/oauth/par`, {
		body: JSON.stringify({
			authorization_details: [
				{
					access_mode: "continuous",
					purpose_code: "https://pdpp.dev/purpose/legacy-profile-test",
					purpose_description: "Use this data for legacy profile test.",
					source: {
						id: "https://registry.pdpp.dev/connectors/slack",
						kind: "connector",
					},
					streams: [{ fields, name: stream }],
					type: "https://pdpp.dev/data-access",
				},
			],
			client_id: clientId,
		}),
		headers: { ...sessionHeaders, "Content-Type": "application/json" },
		method: "POST",
	});
	assert.equal(initiated.status, 201, JSON.stringify(initiated.body));
	const review = await fetchJson(`${urls.asUrl}/consent/review`, {
		body: JSON.stringify({
			request_uri: initiated.body.request_uri,
			subject_id: "owner_local",
		}),
		headers: {
			...sessionHeaders,
			Accept: "application/json",
			"Content-Type": "application/json",
		},
		method: "POST",
	});
	assert.equal(review.status, 200, JSON.stringify(review.body));
	const approved = await fetchJson(`${urls.asUrl}/consent/approve`, {
		body: JSON.stringify({
			approval_review_revision: review.body.approval_review_revision,
			confirm_reviewed_decision: "1", request_uri: initiated.body.request_uri,
		}),
		headers: {
			...sessionHeaders,
			Accept: "application/json",
			"Content-Type": "application/json",
		},
		method: "POST",
	});
	assert.equal(approved.status, 200, JSON.stringify(approved.body));
	assert.ok(approved.body.token, "approval issues a client token");
	return {
		grant: approved.body.grant as Row,
		token: approved.body.token as string,
	};
}

export const SLACK_STREAMS = [
	"workspace",
	"channels",
	"channel_stats",
	"channel_memberships",
	"users",
	"messages",
	"message_attachments",
	"reactions",
	"files",
	"canvases",
	"stars",
	"user_groups",
	"reminders",
	"dm_read_states",
] as const;

export function scratchDir(): string {
	return join(
		tmpdir(),
		`pdpp-legacy-profile-slack-${process.pid}-${Date.now()}`,
	);
}
