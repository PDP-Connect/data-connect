// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Explicit e2e entrypoint. Never imported by the production server.
//
// The reference server with remote access on the managed route, over the relay library's own fixture world
// (the one reachability-stay-on.test.ts runs): the real catalog, consent and route engine, with a synthetic
// provider whose network effects are answered in this process. Nothing leaves the machine.
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import { createServiceVerifier } from "@tnunamak/gozar";
import { startServer } from "../../reference-implementation/server/index.ts";
import { RemoteAccessRoute } from "../../reference-implementation/server/reachability/remote-access-route.ts";
import { FixtureSecretBackend } from "../../reference-implementation/test/fixtures/reachability/secret-backend.ts";
import { stayOnWorld } from "../../reference-implementation/test/fixtures/stay-on-world.ts";
import { requireDiskFloor } from "./disk-floor.mjs";

await requireDiskFloor(process.env, process.cwd(), 110_000_000_000);
const data = process.env.PDPP_DATA_DIR;
if (!data || !process.env.PDPP_OWNER_PASSWORD)
	throw new Error("Use the owned e2e harness");
const target = new URL(process.env.PDPP_REFERENCE_ORIGIN);
if (target.hostname !== "127.0.0.1")
	throw new Error("Fixture target must be the owned loopback console");
const mode = process.argv[2] ?? "unknown";
if (!["unknown", "setup"].includes(mode))
	throw new Error("Unknown fixture mode");
const rsPort = Number(process.env.RS_PORT);
if (!Number.isInteger(rsPort) || rsPort < 1)
	throw new Error("Use the owned e2e harness");

// The desktop app reports its autostart state to the data directory. There is no
// desktop app here, so report the state it would, or the settings page logs a 500.
await writeFile(
	join(data, "autostart-state.json"),
	JSON.stringify({
		enabled: false,
		error: null,
		observedAt: new Date().toISOString(),
		revision: randomUUID(),
	}),
	{ mode: 0o600 },
);

const OWNER = "fixture-owner";
const home = join(data, "reachability-home");
const stateDir = join(data, "reachability-state");
await mkdir(home, { recursive: true, mode: 0o700 });
await mkdir(stateDir, { recursive: true, mode: 0o700 });
// An attached route's controller talks to the server over a private unix socket. The library keeps it in /tmp
// unless told where; the harness sandbox's /tmp is not private, so name a private folder inside the data directory.
const socketDirectory = join(data, "rs");
await mkdir(socketDirectory, { recursive: true, mode: 0o700 });

// "setup" mode: the way asks the owner for one value before it can be approved.
const setupActions =
	mode === "setup"
		? [
				{
					id: "fixture.label",
					kind: "provide-value",
					label: "Fixture label",
					valueLabel: "Label",
					valueFormat: "text",
					required: true,
					digest: "fixture-label-v1",
					disclosure: {
						revision: "fixture-v1",
						text: "Store a non-secret label.",
						links: [],
					},
				},
			]
		: undefined;
// The fact an update to the way adds after the owner approved it: the owner is asked again.
const changedFacts = [
	{
		id: "fixture-changed",
		label: "Cost details",
		value: "A cost the owner has not seen.",
		known: true,
		group: "cost",
		affectsConsent: true,
		source: "https://example.invalid/",
		asOf: "2026-12-09",
	},
];
// Two releases of the app keep one registry lineage, so the later may replace what the earlier left.
const lineage = { id: "e2e-fixture-lineage", replaces: [] };
const embedding = {
	socketDirectory,
	identity: { instanceId: randomUUID(), bootId: randomUUID() },
	secretBackend: new FixtureSecretBackend(),
	hostCapabilities: Object.fromEntries(
		[
			"installer.execute",
			"privilege.elevate",
			"secrets.backend",
			"runtime.attached",
			"runtime.durable",
			"runtime.session",
		].map((id) => [
			id,
			{ known: true, value: id !== "privilege.elevate" && id !== "runtime.session" },
		]),
	),
};

// A server process's worth of remote access: a world and the route over it. A restart is a release of one
// and a boot of the next on the same folders, as it is for the real app.
const generations = [];
async function bringUp(registryDir, facts) {
	let route = null;
	const world = await stayOnWorld({
		home,
		registryDir,
		...(facts ? { facts } : {}),
		...(setupActions ? { setupActions } : {}),
		embedding,
		registryLineage: lineage,
		acknowledge: async (request) => {
			if (!route) throw new Error("not up yet");
			return route.acknowledgeOrigin(request);
		},
	});
	// This host runs routes in the server itself (an attached route), as the server row of the real host does,
	// and offers no session route: that one needs a detached controller process.
	const library = {
		...world.library,
		plan: Object.assign(
			async (request) =>
				(await world.library.plan(request)).filter(
					(way) => way.kind === "attached",
				),
			{ diagnostics: world.library.plan.diagnostics },
		),
	};
	route = new RemoteAccessRoute(library, {
		gate: {
			prepare: async () => {},
			currentTarget: async () => `127.0.0.1:${rsPort}`,
		},
		owner: OWNER,
		wayFile: join(stateDir, "remote-access-way.json"),
	});
	generations.push({ world, route });
	return { world, route };
}
let current = await bringUp(join(data, "reachability-registry"));
// The server calls the route that is current, so a restart swaps it without a new server.
const ownerService = new Proxy(
	{},
	{
		get(_target, key) {
			const value = current.route[key];
			return typeof value === "function" ? value.bind(current.route) : value;
		},
	},
);

const controlToken = randomBytes(32).toString("hex");
const controls = http.createServer(async (request, response) => {
	if (request.headers.authorization !== `Bearer ${controlToken}`) {
		response.writeHead(401).end();
		return;
	}
	try {
		if (request.method === "POST" && request.url === "/relay-status") {
			// The provider's own answer: while set, the address answers this status and no address can be proven.
			let body = "";
			for await (const chunk of request) body += chunk;
			const { status } = JSON.parse(body || "{}");
			current.world.relay.status = Number.isInteger(status) ? status : null;
			response.writeHead(204).end();
			return;
		}
		if (request.method === "POST" && request.url === "/change-facts") {
			// The app restarts after an update that changed what the way states.
			await current.route.release(3000);
			current = await bringUp(
				join(data, "reachability-registry-changed"),
				changedFacts,
			);
			await current.route.boot();
			response.writeHead(204).end();
			return;
		}
		response.writeHead(404).end();
	} catch {
		response
			.writeHead(409)
			.end(JSON.stringify({ error: "fixture-control-failed" }));
	}
});
controls.listen(0, "127.0.0.1");
await once(controls, "listening");

const servers = await startServer({
	reachability: {
		service: ownerService,
		passwordSet: async () => true,
		hostCapabilities: embedding.hostCapabilities,
		serviceVerifier: createServiceVerifier(),
	},
	quiet: true,
});
// A server given its route does not boot it: the host does, once the listener is up.
await current.route.boot();
const way = (await current.route.ways()).ways[0];
if (!way) throw new Error("The fixture lists no way to turn on");
await writeFile(
	join(data, "reachability-browser-plan.json"),
	JSON.stringify({
		mode,
		wayName: way.words.name,
		changedFact: { label: changedFacts[0].label, value: changedFacts[0].value },
		controlOrigin: `http://127.0.0.1:${controls.address().port}`,
		controlToken,
	}),
	{ mode: 0o600 },
);

let closing = false;
async function close() {
	if (closing) return;
	closing = true;
	await current.route.stop().catch(() => undefined);
	for (const { world } of generations) await world.dispose(rsPort);
	controls.close();
	servers.asServer.closeAllConnections();
	servers.rsServer.closeAllConnections();
	servers.asServer.close();
	servers.rsServer.close();
	process.exit(0);
}
process.on("SIGTERM", () => {
	void close().catch(() => process.exit(1));
});
process.on("SIGINT", () => {
	void close().catch(() => process.exit(1));
});
