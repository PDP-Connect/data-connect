// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import type { HostSettings } from "../server/reachability/host-settings.ts";
import { startConsoleHarness } from "./helpers/people/console-harness.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";

test("only the admin can read and change host settings through the console reachability route", async (t) => {
	const previousHost = process.env.HOSTNAME;
	process.env.HOSTNAME = "localhost";
	t.after(() => {
		if (previousHost === undefined) delete process.env.HOSTNAME;
		else process.env.HOSTNAME = previousHost;
	});
	let settings: HostSettings = {
		revision: "initial-revision",
		mode: "off",
		password: { known: true, value: true },
		port: { known: true, value: null },
		target: { known: true, value: "fixture-admin-host" },
		confinement: { known: true, value: true },
	};
	let changes = 0;
	const service = {
		publishedOrigins: () => [],
		mayCarryOutsideRequests: () => false,
		hostSettings: async () => ({ known: true, value: settings }),
		applyHostSettings: async ({ mode, port }: Pick<HostSettings, "mode"> & { port: number | null }) => {
			changes++;
			settings = { ...settings, revision: "updated-revision", mode, port: { known: true, value: port } };
			return settings;
		},
		reconcileAfterRestart: async () => ({ confirmed: [], unconfirmed: [] }),
	};
	const world = await startPeopleWorld({
		reachability: { service: service as never, usage: () => { throw new Error("unused"); } },
	});
	try {
		const consoleHarness = await startConsoleHarness(world);
		const routeUrl = new URL("../../apps/console/src/app/api/reachability/[...path]/route.ts", import.meta.url);
		const { GET, POST }: Record<"GET" | "POST", (request: Request) => Promise<Response>> = await import(routeUrl.href);
		const url = "http://localhost/api/reachability/host-settings";
		const read = () => GET(new Request(url));
		const write = () => POST(new Request(url, {
			method: "POST",
			headers: { Origin: "http://localhost", "Content-Type": "application/json" },
			body: JSON.stringify({ expectedRevision: "initial-revision", mode: "lan", port: 7662 }),
		}));

		const adminRead = await consoleHarness.asRequest("A", read);
		assert.equal(adminRead.status, 200);
		const adminReadBody = await adminRead.json() as {
			data: { value: { target: { value: string } } };
		};
		assert.equal(adminReadBody.data.value.target.value, "fixture-admin-host");

		const [memberRead, memberWrite] = await Promise.all([
			consoleHarness.asRequest("B", read),
			consoleHarness.asRequest("B", write),
		]);
		const memberReadBody = await memberRead.text();
		const memberWriteBody = await memberWrite.text();
		assert.deepEqual({ read: memberRead.status, write: memberWrite.status, changes }, { read: 403, write: 403, changes: 0 });
		assert.ok(!memberReadBody.includes("fixture-admin-host"));
		assert.ok(!memberWriteBody.includes("fixture-admin-host"));

		const adminWrite = await consoleHarness.asRequest("A", write);
		assert.equal(adminWrite.status, 200);
		const adminWriteBody = await adminWrite.json() as { data: { revision: string } };
		assert.equal(adminWriteBody.data.revision, "updated-revision");
		assert.equal(changes, 1);
	} finally {
		await world.close();
	}
});
