// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { createLiveRevisions } from "../server/live-revisions.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import { createPeopleStore, sqlAll } from "../server/stores/people-store.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { peopleTest, registerCompletenessCheck } from "./helpers/people/known-red.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

peopleTest("open-install-live-token-stops-when-a-second-person-joins", async () => {
	const postgresUrl = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
	const dataDir = await mkdtemp(join(tmpdir(), "people-live-open-"));
	const previousDataDir = process.env.PDPP_DATA_DIR;
	process.env.PDPP_DATA_DIR = dataDir;
	if (postgresUrl) await initPostgresStorage({ backend: "postgres", databaseUrl: postgresUrl });
	const live = createLiveRevisions({ tickMs: 60_000 });
	live.register("desktop.autostart", async () => "test-revision");
	const server = await startServer({
		asPort: 0, rsPort: 0, dbPath: ":memory:", ownerAuthPassword: "", quiet: true,
		autoEnrollEligibleSchedules: false, startClientEventDeliveryWorker: false,
		ownerLive: live, ownerLivePingIntervalMs: 60_000,
		...(postgresUrl ? { databaseUrl: postgresUrl } : {}),
		storageBackend: postgresUrl ? "postgres" : "sqlite",
	});
	const base = `http://localhost:${server.asPort}`;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let added = false;
	try {
		const minted = await fetch(`${base}/_ref/owner-live/sessions`, { method: "POST" });
		assert.equal(minted.status, 201, "control: one person can mint with sign-in off");
		const path = ((await minted.json()) as { events_path: string }).events_path;
		assert.ok(path.startsWith("/_ref/owner-live/"), "control: mint returns a live path");
		const stream = await fetch(`${base}${path}`, { headers: { Accept: "text/event-stream" }, signal: AbortSignal.timeout(10_000) });
		assert.equal(stream.status, 200, "control: the sole person can attach");
		assert.ok(stream.body, "control: stream has a body");
		reader = stream.body.getReader();
		const hello = await reader.read();
		assert.match(new TextDecoder().decode(hello.value), /event: hello/, "control: stream delivers its initial event");
		await createPeopleStore().createPerson({
			isAdmin: false, name: "Second", signInName: "live-second", subjectId: "owner_live_second",
			verifier: await createOwnerPasswordVerifier("people-live-second-password"),
		});
		added = true;
		const reattach = await fetch(`${base}${path}`, { headers: { Accept: "text/event-stream" }, signal: AbortSignal.timeout(5_000) });
		if (reattach.status === 200) await reattach.body?.cancel();
		live.bump("desktop.autostart");
		const next = await reader.read();
		const violations = [
			...(reattach.status === 200 ? ["token attached after the second person joined"] : []),
			...(!next.done ? ["open stream delivered after the second person joined"] : []),
		];
		assert.deepEqual(violations, [], `open-install live token or stream survived a second person: ${violations.join(", ")}`);
	} finally {
		await reader?.cancel().catch(() => {});
		if (added) await sqlAll("DELETE FROM people WHERE subject_id = ? RETURNING subject_id", ["owner_live_second"]);
		await closeTestServer(server);
		if (postgresUrl) await closePostgresStorage(); else closeDb();
		if (previousDataDir === undefined) delete process.env.PDPP_DATA_DIR; else process.env.PDPP_DATA_DIR = previousDataDir;
		await rm(dataDir, { recursive: true, force: true });
	}
});

registerCompletenessCheck("people-live-open.test.ts");
