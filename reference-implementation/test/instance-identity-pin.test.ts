// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The identity file and the database must agree. Risk: a redeploy that loses the data folder, or a second
 * server process with a folder of its own, quietly gets a new identity, and every invitation link made
 * under the old one stops working with no sign why. Oracle: the database remembers the public fingerprint
 * of the identity it was first started with; a start with no file, or another file, is refused with a
 * message that names PDPP_DATA_DIR; naming the old fingerprint deliberately accepts the new identity.
 * Runs on SQLite, and on PostgreSQL when the runner names one.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import {
	INSTANCE_IDENTITY_FILE,
	loadOrCreateInstanceIdentity,
} from "../server/instance-identity.ts";
import { ACCEPT_NEW_IDENTITY_ENV } from "../server/instance-identity-pin.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import { readInstanceIdentityPin, sqlAll } from "../server/stores/people-store.ts";
import { closeTestServer, type TestServer } from "./helpers/close-test-server.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const postgresUrl = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const backend = postgresUrl ? "PostgreSQL" : "SQLite";

async function withScratch(fn: (scratch: string) => Promise<void>): Promise<void> {
	const scratch = await mkdtemp(join(tmpdir(), "pdpp-identity-pin-"));
	const before = { dir: process.env.PDPP_DATA_DIR, accept: process.env[ACCEPT_NEW_IDENTITY_ENV] };
	delete process.env[ACCEPT_NEW_IDENTITY_ENV];
	try {
		// A new database for each scenario: a file for SQLite, the runner's database with its pin cleared for PostgreSQL.
		if (postgresUrl) {
			await initPostgresStorage({ backend: "postgres", databaseUrl: postgresUrl });
			await sqlAll("INSERT INTO people_install_state(singleton) VALUES(1) ON CONFLICT(singleton) DO NOTHING RETURNING singleton");
			await sqlAll("UPDATE people_install_state SET instance_identity_fingerprint = NULL WHERE singleton = 1 RETURNING singleton");
			await closePostgresStorage();
		}
		await fn(scratch);
	} finally {
		for (const [name, value] of [["PDPP_DATA_DIR", before.dir], [ACCEPT_NEW_IDENTITY_ENV, before.accept]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		await rm(scratch, { force: true, recursive: true });
	}
}

async function boot(scratch: string, dataDir: string): Promise<{ server: TestServer; close: () => Promise<void> }> {
	process.env.PDPP_DATA_DIR = dataDir;
	const server = await startServer({
		asPort: 0,
		autoEnrollEligibleSchedules: false,
		...(postgresUrl ? { databaseUrl: postgresUrl } : {}),
		dbPath: postgresUrl ? ":memory:" : join(scratch, "pin.sqlite"),
		ownerAuthPassword: "owner password for the identity pin test",
		quiet: true,
		rsPort: 0,
		startClientEventDeliveryWorker: false,
		storageBackend: postgresUrl ? "postgres" : "sqlite",
	});
	return {
		server,
		close: async () => {
			await closeTestServer(server);
			if (postgresUrl) await closePostgresStorage();
			else closeDb();
		},
	};
}

/** Boot expecting the start to be refused; leave nothing running either way. */
async function bootRefused(scratch: string, dataDir: string): Promise<string> {
	let started: Awaited<ReturnType<typeof boot>> | undefined;
	try {
		started = await boot(scratch, dataDir);
	} catch (error) {
		if (postgresUrl) await closePostgresStorage();
		else closeDb();
		return String((error as Error).message);
	}
	await started.close();
	return "";
}

const fingerprintOf = (dataDir: string) => loadOrCreateInstanceIdentity(dataDir).fingerprint;

test(`${backend}: the first start records the identity's fingerprint, and a restart under the same file starts`, async () => {
	await withScratch(async (scratch) => {
		const dataDir = join(scratch, "data");
		const first = await boot(scratch, dataDir);
		const fingerprint = fingerprintOf(dataDir);
		assert.equal(await readInstanceIdentityPin(), fingerprint, "the database now names the identity");
		const stored = JSON.stringify(await sqlAll("SELECT * FROM people_install_state"));
		assert.ok(!stored.includes(JSON.parse(await readFile(join(dataDir, INSTANCE_IDENTITY_FILE), "utf8")).private_key), "never the key");
		await first.close();
		const again = await boot(scratch, dataDir);
		assert.equal(await readInstanceIdentityPin(), fingerprint);
		await again.close();
	});
});

test(`${backend}: a start with the identity file gone is refused, names PDPP_DATA_DIR, and makes no new identity`, async () => {
	await withScratch(async (scratch) => {
		const dataDir = join(scratch, "data");
		await (await boot(scratch, dataDir)).close();
		const fingerprint = fingerprintOf(dataDir);
		fs.rmSync(join(dataDir, INSTANCE_IDENTITY_FILE));
		const message = await bootRefused(scratch, dataDir);
		assert.match(message, /PDPP_DATA_DIR/u);
		assert.match(message, /is missing/u);
		assert.ok(message.includes(fingerprint), "it names the identity the database expects");
		assert.equal(fs.existsSync(join(dataDir, INSTANCE_IDENTITY_FILE)), false, "a refused start leaves no new identity behind");
	});
});

test(`${backend}: a second server with a different identity file is refused`, async () => {
	await withScratch(async (scratch) => {
		await (await boot(scratch, join(scratch, "first"))).close();
		const second = join(scratch, "second");
		loadOrCreateInstanceIdentity(second);
		const message = await bootRefused(scratch, second);
		assert.match(message, /PDPP_DATA_DIR/u);
		assert.match(message, /holds/u);
	});
});

test(`${backend}: naming the old fingerprint accepts the new identity; naming any other does not`, async () => {
	await withScratch(async (scratch) => {
		const first = join(scratch, "first");
		const second = join(scratch, "second");
		await (await boot(scratch, first)).close();
		const old = fingerprintOf(first);

		process.env[ACCEPT_NEW_IDENTITY_ENV] = "AAAA-AAAA-AAAA-AAAA";
		assert.match(await bootRefused(scratch, second), /PDPP_DATA_DIR/u);

		process.env[ACCEPT_NEW_IDENTITY_ENV] = old;
		const accepted = await boot(scratch, second);
		assert.equal(await readInstanceIdentityPin(), fingerprintOf(second), "the database now names the new identity");
		await accepted.close();

		// Left set, it changes nothing: the database no longer names the old identity.
		assert.match(await bootRefused(scratch, first), /PDPP_DATA_DIR/u);
	});
});

/**
 * A server from before the pin kept its identity in the container's own folder (/app/data), under a database
 * that remembers nothing about it. These two tests follow the upgrade steps in deploy/docker and deploy/railway:
 * the old file is copied out of the old container and onto the new data folder.
 */
async function seedPrePinInstall(scratch: string): Promise<{ legacy: string; legacyFingerprint: string }> {
	const legacy = join(scratch, "app-data");
	await (await boot(scratch, legacy)).close();
	const legacyFingerprint = fingerprintOf(legacy);
	// The database as an older server left it: no fingerprint recorded.
	await sqlAllAfterBoot(scratch, "UPDATE people_install_state SET instance_identity_fingerprint = NULL WHERE singleton = 1 RETURNING singleton");
	return { legacy, legacyFingerprint };
}

/** Run one statement on the scratch database while no server is running. */
async function sqlAllAfterBoot(scratch: string, sql: string): Promise<void> {
	if (postgresUrl) {
		await initPostgresStorage({ backend: "postgres", databaseUrl: postgresUrl });
		await sqlAll(sql);
		await closePostgresStorage();
		return;
	}
	initDb(join(scratch, "pin.sqlite"));
	await sqlAll(sql);
	closeDb();
}

test(`${backend}: upgrade, file copied onto the new volume before the new image starts: the old identity is kept`, async () => {
	await withScratch(async (scratch) => {
		const { legacy, legacyFingerprint } = await seedPrePinInstall(scratch);
		const volume = join(scratch, "var-lib-pdpp");
		fs.mkdirSync(volume, { mode: 0o700 });
		fs.copyFileSync(join(legacy, INSTANCE_IDENTITY_FILE), join(volume, INSTANCE_IDENTITY_FILE));
		const started = await boot(scratch, volume);
		assert.equal(await readInstanceIdentityPin(), legacyFingerprint, "links made under the old identity still verify");
		await started.close();
	});
});

test(`${backend}: upgrade, new image started first: the old file is put back by naming the identity the database holds`, async () => {
	await withScratch(async (scratch) => {
		const { legacy, legacyFingerprint } = await seedPrePinInstall(scratch);
		const volume = join(scratch, "var-lib-pdpp");
		await (await boot(scratch, volume)).close(); // the new image's first start: a new identity, now recorded
		const fresh = fingerprintOf(volume);
		assert.notEqual(fresh, legacyFingerprint);
		fs.copyFileSync(join(legacy, INSTANCE_IDENTITY_FILE), join(volume, INSTANCE_IDENTITY_FILE));
		const refused = await bootRefused(scratch, volume);
		assert.match(refused, /PDPP_DATA_DIR/u);
		assert.ok(refused.includes(`${ACCEPT_NEW_IDENTITY_ENV}=${fresh}`), "the message names exactly what to set");
		process.env[ACCEPT_NEW_IDENTITY_ENV] = fresh;
		await (await boot(scratch, volume)).close();
		delete process.env[ACCEPT_NEW_IDENTITY_ENV];
		assert.equal(fingerprintOf(volume), legacyFingerprint);
		const again = await boot(scratch, volume); // and it keeps starting with the variable unset
		assert.equal(await readInstanceIdentityPin(), legacyFingerprint);
		await again.close();
	});
});

test("a new identity file is flushed to disk, then given its name, then its directory is flushed", () => {
	const dir = fs.mkdtempSync(join(tmpdir(), "pdpp-identity-durable-"));
	const events: string[] = [];
	const fsync = mock.method(fs, "fsyncSync", (fd: number) => {
		events.push(fs.fstatSync(fd).isDirectory() ? "fsync directory" : "fsync file");
	});
	const link = mock.method(fs, "linkSync", (existing: fs.PathLike, target: fs.PathLike) => {
		events.push("name");
		link.mock.restore();
		fs.linkSync(existing, target);
	});
	try {
		loadOrCreateInstanceIdentity(dir);
		// The folders above it first, then the file, then its name, then its folder.
		assert.deepEqual(events.slice(-3), ["fsync file", "name", "fsync directory"]);
		assert.ok(events.length >= 4, "the folders above it are flushed too");
		assert.ok(events.slice(0, -3).every((event) => event === "fsync directory"), "and before the file has its name");
	} finally {
		fsync.mock.restore();
		fs.rmSync(dir, { force: true, recursive: true });
	}
});

/**
 * The database records the fingerprint of whatever identity a start-up returns. Risk: a second start-up
 * sees the file the first one has just named, returns its fingerprint, and saves the pin before the first
 * has flushed the directory; a crash then leaves a durable pin and no durable file. Oracle: the order of
 * flushes and returns, with the first start-up held at the moment before its own directory flush.
 */
function holdCreatorBeforeDirectoryFlush(otherStartUp: () => void): { events: string[]; flushed: string[]; restore: () => void } {
	const events: string[] = [];
	/** Folders flushed by the second start-up, in order, by path. */
	const flushed: string[] = [];
	const names = new Map<number, string>();
	const realOpen = fs.openSync;
	const open = mock.method(fs, "openSync", (target: fs.PathLike, flags: fs.OpenMode = "r", mode?: fs.Mode | null) => {
		const handle = realOpen(target, flags, mode);
		names.set(handle, String(target));
		return handle;
	});
	let who = "creator";
	let held = false;
	// Held after the creator has named the file and before it flushes anything more: the moment a peer can see it.
	let named = false;
	const link = mock.method(fs, "linkSync", (existing: fs.PathLike, target: fs.PathLike) => {
		link.mock.restore();
		fs.linkSync(existing, target);
		named = true;
	});
	const fsync = mock.method(fs, "fsyncSync", (fd: number) => {
		const kind = fs.fstatSync(fd).isDirectory() ? "directory" : "file";
		events.push(`${who} fsync ${kind}`);
		if (who === "second" && kind === "directory") flushed.push(names.get(fd) ?? "?");
		if (who === "creator" && kind === "directory" && named && !held) {
			held = true;
			who = "second";
			try {
				otherStartUp();
				events.push("second returned");
			} finally {
				who = "creator";
			}
		}
	});
	return {
		events,
		flushed,
		restore: () => {
			fsync.mock.restore();
			open.mock.restore();
			link.mock.restore();
		},
	};
}

test("a start-up that sees a file another start-up has just named flushes the directory before it returns", () => {
	const dir = fs.mkdtempSync(join(tmpdir(), "pdpp-identity-race-"));
	let secondFingerprint = "";
	const held = holdCreatorBeforeDirectoryFlush(() => {
		secondFingerprint = loadOrCreateInstanceIdentity(dir).fingerprint;
	});
	try {
		const creator = loadOrCreateInstanceIdentity(dir);
		assert.equal(secondFingerprint, creator.fingerprint, "both start-ups got the same identity");
		const second = held.events.slice(held.events.indexOf("second fsync file"), held.events.indexOf("second returned") + 1);
		assert.equal(second[0], "second fsync file");
		assert.equal(second.at(-1), "second returned", "the second flushed before it returned");
		assert.ok(second.slice(1, -1).length >= 1 && second.slice(1, -1).every((event) => event === "second fsync directory"));
	} finally {
		held.restore();
		fs.rmSync(dir, { force: true, recursive: true });
	}
});

test("a start-up that loses the race for the name flushes the directory before it returns the winner's identity", () => {
	const dir = fs.mkdtempSync(join(tmpdir(), "pdpp-identity-race-"));
	const events: string[] = [];
	let who = "loser";
	const fsync = mock.method(fs, "fsyncSync", (fd: number) => {
		events.push(`${who} fsync ${fs.fstatSync(fd).isDirectory() ? "directory" : "file"}`);
	});
	let winnerFingerprint = "";
	const link = mock.method(fs, "linkSync", (existing: fs.PathLike, target: fs.PathLike) => {
		link.mock.restore();
		// The winner names the file first, and has not flushed anything more than its staged file when the loser looks.
		who = "winner";
		winnerFingerprint = loadOrCreateInstanceIdentity(dir).fingerprint;
		who = "loser";
		events.push("loser link");
		fs.linkSync(existing, target); // fails: the name is taken
	});
	try {
		const loser = loadOrCreateInstanceIdentity(dir);
		assert.equal(loser.fingerprint, winnerFingerprint);
		const after = events.slice(events.indexOf("loser link") + 1);
		assert.equal(after[0], "loser fsync file", "the loser flushed the file itself");
		assert.ok(after.length >= 2 && after.slice(1).every((event) => event === "loser fsync directory"), "and the folders on the path to it");
	} finally {
		fsync.mock.restore();
		link.mock.restore();
		fs.rmSync(dir, { force: true, recursive: true });
	}
});

test("a folder the start-up made is flushed into its parent", () => {
	const parent = fs.mkdtempSync(join(tmpdir(), "pdpp-identity-parent-"));
	const dir = join(parent, "made", "here");
	const synced: string[] = [];
	const realOpen = fs.openSync;
	const open = mock.method(fs, "openSync", (target: fs.PathLike, flags: fs.OpenMode = "r", mode?: fs.Mode | null) => {
		const handle = realOpen(target, flags, mode);
		if (flags === "r") synced.push(String(target));
		return handle;
	});
	try {
		loadOrCreateInstanceIdentity(dir);
		for (const folder of [dir, join(parent, "made"), parent]) assert.ok(synced.includes(folder), `${folder} was flushed`);
	} finally {
		open.mock.restore();
		fs.rmSync(parent, { force: true, recursive: true });
	}
});

test("a start-up that sees a file in folders another start-up has just made flushes those folders' entries before it returns", () => {
	const root = fs.mkdtempSync(join(tmpdir(), "pdpp-identity-chain-"));
	const dir = join(root, "made", "here");
	let secondFingerprint = "";
	// The creator has named the file and flushed nothing above it when the second start-up looks: neither
	// `here` in `made`, nor `made` in the root is durable yet. The pin the second one's caller writes
	// would name a file that a power loss makes unreachable unless the second flushes those entries itself.
	const held = holdCreatorBeforeDirectoryFlush(() => {
		secondFingerprint = loadOrCreateInstanceIdentity(dir).fingerprint;
	});
	try {
		const creator = loadOrCreateInstanceIdentity(dir);
		assert.equal(secondFingerprint, creator.fingerprint);
		const returned = held.events.indexOf("second returned");
		assert.ok(returned > 0, "the second start-up returned");
		const upToRoot = [dir, join(root, "made"), root];
		for (const folder of upToRoot) assert.ok(held.flushed.includes(folder), `the second flushed ${folder} before it returned`);
		assert.deepEqual(
			held.flushed.filter((folder) => upToRoot.includes(folder)),
			upToRoot,
			"in order, from the file's folder upward",
		);
	} finally {
		held.restore();
		fs.rmSync(root, { force: true, recursive: true });
	}
});

/**
 * A parent a user can write to and pass through but not open cannot be flushed. Risk: a start-up that makes
 * a new folder under it skips the flush and returns, and the database pins an identity whose folder a power
 * loss can lose. Oracle: a new folder under it fails with a message naming the folder and the fix, and no
 * identity file exists; a data folder that already existed still starts. Skipped when the user can open it
 * anyway (running as root).
 */
const cannotBeLocked = process.getuid?.() === 0 || process.platform === "win32";

function withUnreadableParent(fn: (parent: string) => void): void {
	const root = fs.mkdtempSync(join(tmpdir(), "pdpp-identity-locked-"));
	const parent = join(root, "locked");
	fs.mkdirSync(parent);
	try {
		fn(parent);
	} finally {
		fs.chmodSync(parent, 0o700);
		fs.rmSync(root, { force: true, recursive: true });
	}
}

test("a new folder under a parent that cannot be opened fails closed, names the folder and the fix, and makes no identity", { skip: cannotBeLocked }, () => {
	withUnreadableParent((parent) => {
		fs.chmodSync(parent, 0o300); // write and pass through, not read
		const dir = join(parent, "made", "data");
		assert.throws(
			() => loadOrCreateInstanceIdentity(dir),
			(error: Error) => {
				assert.match(error.message, new RegExp(parent.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")), "names the folder it could not flush");
				assert.match(error.message, /mkdir -p/u, "says to create the folder first");
				assert.match(error.message, /permissions/u, "or fix the permissions");
				return true;
			},
		);
		fs.chmodSync(parent, 0o700);
		assert.equal(fs.existsSync(join(dir, "instance-identity.json")), false, "no identity file was made");
	});
});

test("a data folder that already exists under a parent that cannot be opened still starts, and starts again", { skip: cannotBeLocked }, () => {
	withUnreadableParent((parent) => {
		const dir = join(parent, "data");
		fs.mkdirSync(dir); // made beforehand, as the error message says to
		fs.chmodSync(parent, 0o300);
		const first = loadOrCreateInstanceIdentity(dir).fingerprint;
		assert.equal(loadOrCreateInstanceIdentity(dir).fingerprint, first, "the file that exists is read, with nothing new to flush above it");
	});
});

test("Windows has no directory flush: there, and only there, folders are not flushed", { skip: cannotBeLocked }, () => {
	withUnreadableParent((parent) => {
		fs.chmodSync(parent, 0o300);
		const dir = join(parent, "made", "data");
		const flushed: string[] = [];
		const fsync = mock.method(fs, "fsyncSync", (fd: number) => {
			if (fs.fstatSync(fd).isDirectory()) flushed.push("directory");
		});
		try {
			const identity = loadOrCreateInstanceIdentity(dir, { platform: "win32" });
			assert.equal(flushed.length, 0, "no folder was flushed");
			assert.equal(loadOrCreateInstanceIdentity(dir, { platform: "win32" }).fingerprint, identity.fingerprint);
		} finally {
			fsync.mock.restore();
		}
		// The same call on another platform is the failing case above, not a skip.
		assert.throws(() => loadOrCreateInstanceIdentity(join(parent, "another", "data"), { platform: "linux" }), /cannot make the new folder/u);
	});
});
