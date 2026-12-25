// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An install whose sign-in service is on, for proving that one person cannot use another person's sign-in.
 *
 * The admin (Ada, the install's configured owner) saves, tests and turns on a sign-in service. That service is a
 * fake that checks what a real one checks (`e2e/household-provider-fixture.mjs`: client, redirect address, PKCE
 * verifier, one-use code), reached over loopback only. Sam is the admin's own account at the service. Everyone else
 * joins by invitation or signs in with a password, as a real person would. Run it inside `eachBackend`, which gives
 * it an empty SQLite database or the runner's PostgreSQL.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

import { startHouseholdProviderFixture } from "../../../../e2e/household-provider-fixture.mjs";
import { getDb } from "../../../server/db.ts";
import { buildAsApp } from "../../../server/index.ts";
import { createOwnerPasswordVerifier } from "../../../server/owner-password-verifier.ts";
import { forgetProviderKeys } from "../../../server/people-oidc.ts";
import { isPostgresStorageBackend, postgresQuery } from "../../../server/postgres-storage.ts";
import { getOwnerSessionStore } from "../../../server/stores/owner-session-store.ts";
import { createOwnerPasswordVerifierStore } from "../../../server/stores/owner-password-verifier-store.ts";
import { createPeopleStore, type PersonRecord } from "../../../server/stores/people-store.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "../introspection-test-credentials.ts";
import { OWNER_PASSWORD, signInAs } from "./world.ts";

export const SESSION_COOKIE = "pdpp_owner_session";
export const BROWSER_COOKIE = "pdpp_people_oidc";
const ADMIN_SUBJECT = "provider-isolation-admin";
/** A route that never answers fails its test here, not at the runner's time limit. */
const REQUEST_MS = 10_000;

type Fixture = Awaited<ReturnType<typeof startHouseholdProviderFixture>>;
/** The accounts the fake service holds: Sam is the admin's, Maya and Maya's namesake are anyone's. */
export type ServiceAccount = "sam" | "maya" | "maya-other";

async function loopbackPort() {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const address = probe.address();
	assert.ok(address && typeof address === "object");
	await new Promise<void>((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())));
	return address.port;
}

export function cookieOf(response: Response, name: string): string | undefined {
	return response.headers.getSetCookie().find((item) => item.startsWith(`${name}=`))?.split(";")[0];
}

export function locationOf(response: Response): string {
	const url = response.headers.get("Location");
	assert.ok(url, `expected a redirect, got ${response.status}`);
	return url;
}

export function sessionHash(sessionCookie: string): string {
	return createHash("sha256").update(sessionCookie.slice(sessionCookie.indexOf("=") + 1)).digest("base64url");
}

export interface ProviderWorld {
	/** The admin's session. */
	readonly admin: string;
	/** Sign in as `account` at the fake service for the attempt `start` began, up to (not including) the server's callback. */
	authorize(start: Response, account: ServiceAccount): Promise<{ browser: string; callback: URL; start: Response }>;
	readonly fixture: Fixture;
	get(path: string | URL, cookies?: string): Promise<Response>;
	/** A one-use invitation for someone named `name`. */
	invite(name: string): Promise<string>;
	/** Someone invited by name who joined through the service: a session, no password, no sign-in name. */
	joinThroughService(name: string, account: ServiceAccount): Promise<string>;
	/** A person with a password of their own and no link to the service. */
	member(name: string, signInName: string, password: string): Promise<{ person: PersonRecord; session: string }>;
	readonly origin: string;
	readonly people: ReturnType<typeof createPeopleStore>;
	post(path: string, body: Record<string, unknown>, cookies?: string): Promise<Response>;
	/** Sign in with the service as `account`, finishing the callback; the reply is the server's. */
	providerSignIn(account: ServiceAccount): Promise<Response>;
	/** Run a statement against whichever store the runner supplied. */
	sql(text: string, params: unknown[]): Promise<void>;
}

/** Whether the session still opens the install, read from the store the server reads. */
export async function sessionIsLive(cookie: string): Promise<boolean> {
	return (await getOwnerSessionStore().readSession(sessionHash(cookie), Math.floor(Date.now() / 1000))) !== null;
}

/** Whose session this is, read from the store the server reads: the person's subject, or null when it opens nothing. */
export async function sessionSubject(cookie: string): Promise<string | null> {
	return (await getOwnerSessionStore().readSession(sessionHash(cookie), Math.floor(Date.now() / 1000)))?.sub ?? null;
}

async function replyOf(response: Response): Promise<{ body: unknown; status: number }> {
	const text = await response.text();
	let body: unknown = text;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		// A page keeps its text.
	}
	return { body, status: response.status };
}

/**
 * A member sends `method path` to an admin-only route, and the same to an address that does not exist. Returns both
 * replies, as the isolation helpers read them, with the response itself so a caller can look at headers.
 */
export async function memberAsks(
	world: ProviderWorld,
	method: "GET" | "POST",
	path: string,
	body: Record<string, unknown>,
	session: string,
) {
	const send = (target: string) => (method === "GET" ? world.get(target, session) : world.post(target, body, session));
	const unknownPath = `${path}-nobody-has-this`;
	const asked = await send(path);
	const unknown = await send(unknownPath);
	return { asked, askedReply: await replyOf(asked.clone()), unknownPath, unknownReply: await replyOf(unknown) };
}

export interface ProviderWorldOptions {
	/**
	 * After the sign-in service is on, the server restarts without the owner's environment password, as an owner who
	 * signs in only through the service runs it: the owner has no password of any kind, the admin session stays valid.
	 */
	readonly ownerHasNoPassword?: boolean;
}

export async function withProviderWorld(
	run: (world: ProviderWorld) => Promise<void>,
	options: ProviderWorldOptions = {},
): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "pdpp-provider-isolation-"));
	const previous = { required: process.env.PDPP_OWNER_AUTH_REQUIRED, dataDir: process.env.PDPP_DATA_DIR };
	process.env.PDPP_OWNER_AUTH_REQUIRED = "1";
	process.env.PDPP_DATA_DIR = directory;
	const ca = getCACertificates("default");
	let fixture: Fixture | undefined;
	let app: ReturnType<typeof buildAsApp> | undefined;
	try {
		const people = createPeopleStore();
		await people.adoptInstallOwner(ADMIN_SUBJECT);
		// The app is built with its own address, so the port is picked before it can bind it. Another server on the
		// machine can take that port in between; then a new port is picked and the app is built again.
		let origin = "";
		for (let tries = 1; app === undefined; tries += 1) {
			const port = await loopbackPort();
			origin = `http://127.0.0.1:${port}`;
			const built = buildAsApp({
				asPublicUrl: origin,
				ownerAuthPassword: OWNER_PASSWORD,
				ownerAuthSubjectId: ADMIN_SUBJECT,
				ownerPasswordVerifierStore: createOwnerPasswordVerifierStore(),
				...TEST_INTROSPECTION_SERVER_OPTS,
			});
			try {
				await built.listen(port, "127.0.0.1");
				app = built;
			} catch (error) {
				await built.fastify.close();
				if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || tries === 5) throw error;
			}
		}
		// The server keeps a provider's keys by its address. This provider is new, even on an address an earlier one had.
		forgetProviderKeys();
		fixture = await startHouseholdProviderFixture({ callbackUrl: `${origin}/owner/provider/callback` });
		const service = fixture;
		setDefaultCACertificates([...ca, await readFile(service.certificatePath, "utf8")]);
		const admin = await signInAs(origin, "", OWNER_PASSWORD);
		const get = (path: string | URL, cookies = "") =>
			fetch(new URL(path, origin), { headers: { Cookie: cookies }, redirect: "manual", signal: AbortSignal.timeout(REQUEST_MS) });
		const post = (path: string, body: Record<string, unknown>, cookies = "") =>
			fetch(new URL(path, origin), {
				method: "POST",
				body: JSON.stringify(body),
				headers: { "Content-Type": "application/json", Cookie: cookies },
				redirect: "manual",
				signal: AbortSignal.timeout(REQUEST_MS),
			});
		async function authorize(start: Response, account: ServiceAccount) {
			assert.equal(start.status, 303, await start.clone().text());
			const choice = await (await fetch(new URL(locationOf(start)))).text();
			const attempt = /name="attempt" value="([^"]+)"/u.exec(choice)?.[1];
			assert.ok(attempt, "the service showed its account choice");
			const selected = await fetch(new URL("/authorize", service.issuer), {
				method: "POST",
				body: new URLSearchParams({ attempt, person: account }),
				redirect: "manual",
			});
			assert.equal(selected.status, 303);
			const browser = cookieOf(start, BROWSER_COOKIE);
			assert.ok(browser);
			return { browser, callback: new URL(locationOf(selected)), start };
		}

		// The install's admin turns the service on: save, test with a current password, then enable.
		const saved = await post(
			"/owner/provider/config",
			{ issuer: service.issuer, clientId: service.clientId, label: "Household" },
			admin,
		);
		assert.equal(saved.status, 201);
		const { revision } = (await saved.json()) as { revision: string };
		const test = await authorize(
			await post("/owner/provider/test", { revision, currentPassword: OWNER_PASSWORD }, admin),
			"sam",
		);
		const tested = await get(test.callback, `${admin}; ${test.browser}`);
		assert.equal(tested.status, 200);
		const testedRevision = ((await tested.json()) as { revision: string }).revision;
		assert.equal((await post("/owner/provider/enable", { revision: testedRevision }, admin)).status, 204);
		assert.equal((await post("/owner/people/first-invite", { name: "Sam", signInName: "sam" }, admin)).status, 200);

		if (options.ownerHasNoPassword) {
			const port = Number(new URL(origin).port);
			await app.fastify.close();
			app = undefined;
			const restarted = buildAsApp({
				asPublicUrl: origin,
				hasActiveHouseholdProvider: true,
				ownerAuthSubjectId: ADMIN_SUBJECT,
				ownerPasswordVerifierStore: createOwnerPasswordVerifierStore(),
				...TEST_INTROSPECTION_SERVER_OPTS,
			});
			await restarted.listen(port, "127.0.0.1");
			app = restarted;
		}

		const world: ProviderWorld = {
			admin,
			authorize,
			fixture: service,
			get,
			origin,
			people,
			post,
			async invite(name) {
				const created = await post("/owner/people/invites", { name }, admin);
				assert.equal(created.status, 201);
				const { link } = (await created.json()) as { link: string };
				return new URLSearchParams(new URL(link).hash.slice(1)).get("token")!;
			},
			async joinThroughService(name, account) {
				const joining = await authorize(await post("/owner/provider/invite", { token: await world.invite(name) }), account);
				const proof = (await (await get(joining.callback, joining.browser)).json()) as { confirmation: string };
				const joined = await post("/owner/provider/confirm", { confirmation: proof.confirmation }, joining.browser);
				assert.equal(joined.status, 303);
				const session = cookieOf(joined, SESSION_COOKIE);
				assert.ok(session);
				return session;
			},
			async providerSignIn(account) {
				const attempt = await authorize(await post("/owner/provider/login", {}), account);
				return await get(attempt.callback, attempt.browser);
			},
			async member(name, signInName, password) {
				const person = await people.createPerson({
					isAdmin: false,
					name,
					signInName,
					subjectId: `provider-isolation-${signInName}`,
					verifier: await createOwnerPasswordVerifier(password),
				});
				return { person, session: await signInAs(origin, signInName, password) };
			},
			async sql(text, params) {
				let n = 0;
				if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
				else getDb().prepare(text).run(...params);
			},
		};
		await run(world);
	} finally {
		setDefaultCACertificates(ca);
		await Promise.all([app?.fastify.close(), fixture?.close()]);
		for (const [name, value] of [
			["PDPP_OWNER_AUTH_REQUIRED", previous.required],
			["PDPP_DATA_DIR", previous.dataDir],
		] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		await rm(directory, { recursive: true, force: true });
	}
}
