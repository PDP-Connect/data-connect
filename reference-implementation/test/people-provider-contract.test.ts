// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the install's own sign-in provider (OIDC) may and may not do.
 *
 * Every refusal here is made by a fake provider that checks what a real one
 * checks (client, redirect address, PKCE verifier, one-use code), so the
 * server's refusal is its own and not the fixture's leniency. A person is
 * matched by issuer and subject only, never by email (DEC-250).
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mock } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { startHouseholdProviderFixture } from "../../e2e/household-provider-fixture.mjs";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { buildAsApp } from "../server/index.ts";
import { OWNER_CSRF_COOKIE_NAME } from "../server/owner-csrf.ts";
import { forgetProviderKeys, startOidc } from "../server/people-oidc.ts";
import { parseResetArguments } from "../cli/commands/reset-owner-password.ts";
import { main as pdppCli } from "../cli/main.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { hashRecoveryCode } from "../server/owner-recovery-code.ts";
import { systemScope } from "../server/person-scope.ts";
import { AdminResetRefusedError, resetAdminPassword } from "../server/people-admin-reset.ts";
import { closePostgresStorage, initPostgresStorage, isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createConsentChallengeStore } from "../server/stores/consent-challenge-store.ts";
import { createOwnerPasswordVerifierStore, FirstPasswordFenceError, readPersonVerifierRevision } from "../server/stores/owner-password-verifier-store.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import { disableOidc, findOidcLoginSubject, hasActiveOidcLink, isOidcIdentityLinked, isPersonLinkedToActiveOidc, isPersonWaitingOnActiveOidc, linkOidcIdentity, listActiveOidcSubjects, providerPasswordFence, readOidcConfig, unlinkOidcIdentity } from "../server/stores/people-oidc-store.ts";
import { changePersonAccess, createPeopleStore, type PeopleStore, type PersonRecord, redeemPeopleInvite, setPersonAdmin } from "../server/stores/people-store.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { peopleTest, registerCompletenessCheck } from "./helpers/people/known-red.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { OWNER_PASSWORD, signInAs } from "./helpers/people/world.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { NO_WAY_IN, type SignInWays, signInWayWords } from "../server/sign-in-service-words.ts";

const ownerSubject = "provider-contract-admin";
const SESSION_COOKIE = "pdpp_owner_session";
const BROWSER_COOKIE = "pdpp_people_oidc";

type Fixture = Awaited<ReturnType<typeof startHouseholdProviderFixture>>;
type Person = "sam" | "maya" | "maya-other";

async function loopbackPort() {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const address = probe.address();
	assert.ok(address && typeof address === "object");
	await new Promise<void>((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
	return address.port;
}

function cookieOf(response: Response, name: string): string | undefined {
	return response.headers.getSetCookie().find((item) => item.startsWith(`${name}=`))?.split(";")[0];
}

function locationOf(response: Response): string {
	const url = response.headers.get("Location");
	assert.ok(url, `expected a redirect, got ${response.status}`);
	return url;
}

function sessionHash(sessionCookie: string): string {
	return createHash("sha256").update(sessionCookie.slice(sessionCookie.indexOf("=") + 1)).digest("base64url");
}

interface World {
	readonly admin: string;
	readonly fixture: Fixture;
	readonly origin: string;
	readonly people: ReturnType<typeof createPeopleStore>;
	/** Run the provider's own pages for an attempt the server started, as `person`. */
	authorize(
		start: Response,
		person: Person,
		tamper?: (authorization: URL) => void,
	): Promise<{ browser: string; callback: URL; start: Response }>;
	get(path: string | URL, cookies?: string): Promise<Response>;
	invite(name: string): Promise<string>;
	post(path: string, body: Record<string, unknown>, cookies?: string): Promise<Response>;
	/** Sign in with the provider as `person`, finishing the callback. */
	providerSignIn(person: Person): Promise<Response>;
}

async function withProviderWorld(
	run: (world: World) => Promise<void>,
	options: { readProviderLabel?: () => Promise<string | undefined>; desktopPassword?: boolean; providerPort?: number | undefined } = {},
): Promise<void> {
	const people = createPeopleStore();
	await people.adoptInstallOwner(ownerSubject);
	// The app is built with its own address, so the port is picked before it can bind it. Another server on the
	// machine can take that port in between; then a new port is picked and the app is built again.
	let origin = "";
	let app: ReturnType<typeof buildAsApp> | undefined;
	for (let tries = 1; app === undefined; tries += 1) {
		const port = await loopbackPort();
		origin = `http://127.0.0.1:${port}`;
		const built = buildAsApp({
			asPublicUrl: origin, ownerAuthPassword: OWNER_PASSWORD, ownerAuthSubjectId: ownerSubject,
			ownerPasswordVerifierStore: createOwnerPasswordVerifierStore(),
			...(options.desktopPassword ? { ownerPasswordManagedByDesktop: true } : {}),
			...(options.readProviderLabel ? { readProviderLabel: options.readProviderLabel } : {}),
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
	const listening = app;
	// The server keeps a provider's keys by its address. This provider is new, even on an address an earlier one had.
	forgetProviderKeys();
	const ca = getCACertificates("default");
	const fixture = await startHouseholdProviderFixture({ callbackUrl: `${origin}/owner/provider/callback`, port: options.providerPort })
		.catch(async (error: unknown) => {
			await listening.fastify.close();
			throw error;
		});
	try {
		setDefaultCACertificates([...ca, await readFile(fixture.certificatePath, "utf8")]);
		const admin = await signInAs(origin, "", OWNER_PASSWORD);
		const get = (path: string | URL, cookies = "") =>
			fetch(new URL(path, origin), { headers: { Cookie: cookies }, redirect: "manual" });
		const post = (path: string, body: Record<string, unknown>, cookies = "") =>
			fetch(new URL(path, origin), {
				method: "POST", body: JSON.stringify(body),
				headers: { "Content-Type": "application/json", Cookie: cookies }, redirect: "manual",
			});
		async function authorize(start: Response, person: Person, tamper?: (authorization: URL) => void) {
			assert.equal(start.status, 303, await start.clone().text());
			const authorization = new URL(locationOf(start));
			tamper?.(authorization);
			const choice = await (await fetch(authorization)).text();
			const attempt = /name="attempt" value="([^"]+)"/u.exec(choice)?.[1];
			assert.ok(attempt, "the provider showed its account choice");
			const selected = await fetch(new URL("/authorize", fixture.issuer), {
				method: "POST", body: new URLSearchParams({ attempt, person }), redirect: "manual",
			});
			assert.equal(selected.status, 303);
			const browser = cookieOf(start, BROWSER_COOKIE);
			assert.ok(browser);
			return { browser, callback: new URL(locationOf(selected)), start };
		}

		// The install's admin turns on the provider: save, test with a current
		// password, then enable. Sam is the admin's provider account.
		const saved = await post("/owner/provider/config", {
			issuer: fixture.issuer, clientId: fixture.clientId, label: "Household",
		}, admin);
		assert.equal(saved.status, 201);
		const { revision } = await saved.json() as { revision: string };
		const test = await authorize(await post("/owner/provider/test", { revision, currentPassword: OWNER_PASSWORD }, admin), "sam");
		const tested = await get(test.callback, `${admin}; ${test.browser}`);
		assert.equal(tested.status, 200);
		// Starting a test gives the draft a new revision; Enable names that one.
		const testedRevision = (await tested.json() as { revision: string }).revision;
		assert.equal((await post("/owner/provider/enable", { revision: testedRevision }, admin)).status, 204);
		assert.equal((await post("/owner/people/first-invite", { name: "Sam", signInName: "sam" }, admin)).status, 200);

		await run({
			admin, authorize, fixture, get, origin, people, post,
			async invite(name) {
				const created = await post("/owner/people/invites", { name }, admin);
				assert.equal(created.status, 201);
				const { link } = await created.json() as { link: string };
				return new URLSearchParams(new URL(link).hash.slice(1)).get("token")!;
			},
			async providerSignIn(person) {
				const attempt = await authorize(await post("/owner/provider/login", {}), person);
				return await get(attempt.callback, attempt.browser);
			},
		});
	} finally {
		mock.timers.reset();
		setDefaultCACertificates(ca);
		await Promise.all([listening.fastify.close(), fixture.close()]);
	}
}

/** One body on SQLite, or on the runner's PostgreSQL when it names one. */
/** Where the storage `onConfiguredStorage` opened lives, for a server command run in its own process. */
let storageForCommands: Record<string, string> = {};

async function onConfiguredStorage(run: (reopen: () => Promise<void>) => Promise<void>): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "pdpp-provider-contract-"));
	const previous = { required: process.env.PDPP_OWNER_AUTH_REQUIRED, dataDir: process.env.PDPP_DATA_DIR };
	process.env.PDPP_OWNER_AUTH_REQUIRED = "1";
	process.env.PDPP_DATA_DIR = directory;
	try {
		await initDb(configuredPostgresTestUrl ? ":memory:" : join(directory, "pdpp.sqlite"));
		if (configuredPostgresTestUrl) {
			const databaseName = `pdpp_test_people_${randomBytes(4).toString("hex")}_1`;
			await withTemporaryPostgresDatabase({ connectionString: configuredPostgresTestUrl, databaseName }, async (databaseUrl) => {
				storageForCommands = { PDPP_DATABASE_URL: databaseUrl };
				await initPostgresStorage({ backend: "postgres", databaseUrl });
				try {
					await run(async () => {
						await closePostgresStorage();
						await initPostgresStorage({ backend: "postgres", databaseUrl });
					});
				} finally {
					await closePostgresStorage();
				}
			});
		} else {
			storageForCommands = { PDPP_DB_PATH: join(directory, "pdpp.sqlite") };
			await run(async () => {
				closeDb();
				await initDb(join(directory, "pdpp.sqlite"));
			});
		}
	} finally {
		closeDb();
		for (const [name, value] of [["PDPP_OWNER_AUTH_REQUIRED", previous.required], ["PDPP_DATA_DIR", previous.dataDir]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		await rm(directory, { recursive: true, force: true });
	}
}

peopleTest("provider-sign-in-refuses-every-bad-token-and-attempt", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const wrongVerifier = (authorization: URL) => {
		// A challenge made from some other verifier: the provider will hold the
		// wrong one, so the server's real verifier cannot satisfy it.
		authorization.searchParams.set("code_challenge", createHash("sha256").update("a different verifier entirely").digest("base64url"));
	};

	// The fake is only a fair judge if it really checks the verifier.
	const probe = await world.authorize(await world.post("/owner/provider/login", {}), "sam");
	const probeToken = await fetch(new URL("/token", fixture.issuer), {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code", client_id: fixture.clientId, code: probe.callback.searchParams.get("code")!,
			redirect_uri: `${world.origin}/owner/provider/callback`, code_verifier: randomBytes(32).toString("base64url"),
		}),
	});
	assert.equal(probeToken.status, 400, "the fake provider refuses a code redeemed with the wrong PKCE verifier");
	assert.deepEqual(await probeToken.json(), { error: "invalid_grant" });

	const before = await people.count();
	const refusals: Array<{
		name: string;
		setup?: () => void;
		tamper?: (authorization: URL) => void;
		mangle?: (callback: URL) => void;
		code: string;
	}> = [
		{ name: "wrong issuer", setup: () => fixture.setFault("wrong-issuer"), code: "provider_verification_failed" },
		{ name: "wrong audience", setup: () => fixture.setFault("wrong-audience"), code: "provider_verification_failed" },
		{ name: "bad signature", setup: () => fixture.setFault("bad-signature"), code: "provider_verification_failed" },
		{ name: "expired token", setup: () => fixture.setFault("expired"), code: "provider_verification_failed" },
		{ name: "PKCE verifier that doesn't match", tamper: wrongVerifier, code: "provider_verification_failed" },
		{ name: "bad state", mangle: (callback) => callback.searchParams.set("state", "x".repeat(43)), code: "invalid_provider_attempt" },
	];
	for (const refusal of refusals) {
		for (const purpose of ["login", "invite"] as const) {
			const label = `${refusal.name} at ${purpose}`;
			fixture.setFault("none");
			refusal.setup?.();
			const token = purpose === "invite" ? await world.invite("Maya") : "";
			const start = await world.post(`/owner/provider/${purpose}`, purpose === "invite" ? { token } : {});
			const attempt = await world.authorize(start, purpose === "invite" ? "maya" : "sam", refusal.tamper);
			refusal.mangle?.(attempt.callback);
			const response = await world.get(attempt.callback, attempt.browser);
			assert.equal(response.status, 400, label);
			assert.deepEqual(await response.json(), { error: { code: refusal.code } }, label);
			assert.equal(cookieOf(response, SESSION_COOKIE), undefined, `${label} starts no session`);
			assert.equal(await people.count(), before, `${label} admits nobody`);
			if (purpose === "invite") {
				assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya" }), false, `${label} links no identity`);
			}
		}
	}
	fixture.setFault("none");

	// A state that was real but is now spent cannot sign anyone in a second time.
	const spent = await world.authorize(await world.post("/owner/provider/login", {}), "sam");
	assert.equal((await world.get(spent.callback, spent.browser)).status, 303);
	assert.equal((await world.get(spent.callback, spent.browser)).status, 400, "a callback cannot be replayed");
	// A real state with a different browser than the one that began it.
	const stolen = await world.authorize(await world.post("/owner/provider/login", {}), "sam");
	assert.equal((await world.get(stolen.callback, `${BROWSER_COOKIE}=${randomBytes(32).toString("base64url")}`)).status, 400,
		"a callback from another browser is refused");
})));

peopleTest("provider-sign-in-matches-issuer-and-subject-never-email", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const issuer = fixture.issuer;
	// Maya joins by provider; the provider tells us her email.
	const token = await world.invite("Maya");
	const joining = await world.authorize(await world.post("/owner/provider/invite", { token }), "maya");
	const confirmation = await world.get(joining.callback, joining.browser);
	const proof = await confirmation.json() as { confirmation: string; email: string };
	assert.equal(proof.email, "maya@household.invalid");
	const joined = await world.post("/owner/provider/confirm", { confirmation: proof.confirmation }, joining.browser);
	assert.equal(joined.status, 303);
	const mayaSession = cookieOf(joined, SESSION_COOKIE);
	assert.ok(mayaSession);
	const everyone = await people.count();

	// The same email under another subject is another account at the provider.
	const other = await world.providerSignIn("maya-other");
	assert.equal(other.status, 403, "the same email with a different subject is refused");
	assert.deepEqual(await other.json(), { error: { code: "provider_person_unavailable" } });
	assert.equal(cookieOf(other, SESSION_COOKIE), undefined);
	assert.equal(await people.count(), everyone, "an email never creates or merges a person");

	// Nor can it take Maya's seat by being invited: it joins as its own person.
	const second = await world.invite("Alex");
	const alexJoining = await world.authorize(await world.post("/owner/provider/invite", { token: second }), "maya-other");
	const alexProof = await (await world.get(alexJoining.callback, alexJoining.browser)).json() as { confirmation: string; email: string | null };
	assert.equal(alexProof.email, null, "an email the provider has not verified is never shown as who is joining");
	const alexJoined = await world.post("/owner/provider/confirm", { confirmation: alexProof.confirmation }, alexJoining.browser);
	assert.equal(alexJoined.status, 303);
	const alexSession = cookieOf(alexJoined, SESSION_COOKIE);
	assert.ok(alexSession);
	const sessions = getOwnerSessionStore();
	const now = Math.floor(Date.now() / 1000);
	const [mayaRecord, alexRecord] = await Promise.all([
		sessions.readSession(sessionHash(mayaSession), now), sessions.readSession(sessionHash(alexSession), now),
	]);
	assert.ok(mayaRecord && alexRecord);
	assert.notEqual(mayaRecord.sub, alexRecord.sub, "the same email is two people because it is two subjects");
	const signedBackIn = await world.providerSignIn("maya");
	assert.equal(signedBackIn.status, 303);
	const backIn = cookieOf(signedBackIn, SESSION_COOKIE);
	assert.ok(backIn);
	assert.equal((await sessions.readSession(sessionHash(backIn), now))?.sub, mayaRecord.sub,
		"the subject, not the email, finds Maya");
	assert.equal(await isOidcIdentityLinked({ issuer, subject: "household-maya-other" }), true);
})));

peopleTest("provider-link-needs-a-recent-password", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const password = "a password only Maya knows";
	const created = await people.createPerson({
		isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_with_password",
		verifier: await createOwnerPasswordVerifier(password),
	});
	assert.ok(created);
	const maya = await signInAs(world.origin, "maya", password);

	assert.equal((await world.post("/owner/provider/link", { currentPassword: password })).status, 401, "linking needs a signed-in person");
	assert.equal((await world.post("/owner/provider/link", {}, maya)).status, 401, "a signed-in browser alone cannot link");
	assert.equal((await world.post("/owner/provider/link", { currentPassword: "not her password" }, maya)).status, 401);
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya" }), false);

	// A browser with no session cannot finish a link another browser started.
	const orphaned = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, maya), "maya");
	assert.equal((await world.get(orphaned.callback, orphaned.browser)).status, 400, "another browser, with no session, cannot finish a link");
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya" }), false);

	// A recent password starts the link; the account the provider returns is bound to this person.
	const attempt = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, maya), "maya");
	assert.equal(new URL(attempt.start.headers.get("Location")!).searchParams.get("prompt"), "login",
		"the provider is asked which account, not left to choose silently");
	const linked = await world.get(attempt.callback, `${maya}; ${attempt.browser}`);
	assert.equal(linked.status, 200, await linked.clone().text());
	assert.deepEqual(await linked.json(), { linked: true });
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya" }), true);
	const signedIn = await world.providerSignIn("maya");
	assert.equal(signedIn.status, 303, "the linked provider account now signs her in");
	const again = await world.post("/owner/provider/link", { currentPassword: password }, maya);
	assert.equal(again.status, 409, "an already linked person is told so, before any provider round trip");
	assert.deepEqual(await again.json(), { error: { code: "provider_already_linked" } });

	// An account the provider already gave to someone else cannot be taken by linking.
	const other = await people.createPerson({
		isAdmin: false, name: "Jo", signInName: "jo", subjectId: "person_jo_with_password",
		verifier: await createOwnerPasswordVerifier(password),
	});
	assert.ok(other);
	const jo = await signInAs(world.origin, "jo", password);
	const taken = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, jo), "sam");
	const refused = await world.get(taken.callback, `${jo}; ${taken.browser}`);
	assert.equal(refused.status, 409);
	assert.deepEqual(await refused.json(), { error: { code: "provider_identity_already_linked" } });

	// Two people finishing a link to the same provider account at once: one wins.
	const ana = await people.createPerson({
		isAdmin: false, name: "Ana", signInName: "ana", subjectId: "person_ana_with_password",
		verifier: await createOwnerPasswordVerifier(password),
	});
	assert.ok(ana);
	const anaSession = await signInAs(world.origin, "ana", password);
	const [joRace, anaRace] = [
		await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, jo), "maya-other"),
		await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, anaSession), "maya-other"),
	];
	const raced = await Promise.all([
		world.get(joRace.callback, `${jo}; ${joRace.browser}`), world.get(anaRace.callback, `${anaSession}; ${anaRace.browser}`),
	]);
	assert.deepEqual(raced.map((response) => response.status).sort(), [200, 409], "one provider account links to one person");
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya-other" }), true);
	const loser = raced.find((response) => response.status === 409)!;
	assert.deepEqual(await loser.json(), { error: { code: "provider_identity_already_linked" } });

	// The password is only good for the attempt it started: late is refused.
	const lateUser = raced[0]!.status === 200 ? anaSession : jo;
	const late = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, lateUser), "sam");
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	mock.timers.tick(11 * 60 * 1000);
	const tooLate = await world.get(late.callback, `${lateUser}; ${late.browser}`);
	assert.equal(tooLate.status, 400, "a link finished long after the password was typed is refused");
	assert.deepEqual(await tooLate.json(), { error: { code: "invalid_provider_attempt" } });
	mock.timers.reset();
	assert.equal((await world.get(late.callback, `${lateUser}; ${late.browser}`)).status, 400, "the late attempt stays spent");
})));

peopleTest("one-invite-redeemed-twice-at-once-has-one-winner", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const token = await world.invite("Maya");
	const before = await people.count();
	const confirmationFor = async (person: Person) => {
		const attempt = await world.authorize(await world.post("/owner/provider/invite", { token }), person);
		const response = await world.get(attempt.callback, attempt.browser);
		assert.equal(response.status, 200);
		const { confirmation } = await response.json() as { confirmation: string };
		return { browser: attempt.browser, confirmation };
	};
	const [first, second] = [await confirmationFor("maya"), await confirmationFor("maya-other")];
	const password = "a password chosen at the same moment";
	const outcomes = await Promise.all([
		world.post("/owner/provider/confirm", { confirmation: first.confirmation }, first.browser),
		world.post("/owner/provider/confirm", { confirmation: second.confirmation }, second.browser),
		world.post("/owner/invite/accept", { token, signInName: "maya-by-password", password }),
	]);
	const winners = outcomes.filter((outcome) => outcome.status === 303 || outcome.status === 201);
	assert.equal(winners.length, 1, `exactly one redemption wins: ${outcomes.map((outcome) => outcome.status).join(", ")}`);
	assert.equal(await people.count(), before + 1, "one invite makes one person");
	const linked = await Promise.all(["household-maya", "household-maya-other"].map((subject) =>
		isOidcIdentityLinked({ issuer: fixture.issuer, subject })));
	assert.ok(linked.filter(Boolean).length <= 1, "at most the winner's provider account is linked");
	assert.equal((await world.post("/owner/invite/preview", { token })).status, 404, "the invite is spent");
})));

peopleTest("sign-in-page-leads-with-the-provider-and-keeps-the-password-one-step-away", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const page = async (path: string, cookies = "") => (await world.get(path, cookies)).text();
	const returnTo = "/settings/sign-in";
	const first = await page(`/owner/login?return_to=${encodeURIComponent(returnTo)}`);
	assert.match(first, /Continue with Household/u);
	assert.doesNotMatch(first, /Not you\?/u, "nobody is named on this page, so there is no one to say it is not");
	assert.doesNotMatch(first, /name="password"/u, "the password form waits until it is asked for");
	const link = /<a href="([^"]+)">Use a password instead<\/a>/u.exec(first)?.[1]?.replaceAll("&amp;", "&");
	assert.ok(link, "a plain link opens the password form");
	assert.equal(new URL(link, world.origin).searchParams.get("return_to"), returnTo, "the link keeps where the person was going");
	assert.match(first, /Help signing in/u);

	const withPassword = await page(link);
	// The explicit password page reads nothing about the provider, so it cannot name it; the way back is one link.
	assert.doesNotMatch(withPassword, /Continue with/u);
	const back = /<a href="([^"]+)">Use your sign-in service instead<\/a>/u.exec(withPassword)?.[1]?.replaceAll("&amp;", "&");
	assert.ok(back, "the provider stays one link away");
	assert.equal(new URL(back, world.origin).searchParams.get("return_to"), returnTo);
	assert.match(withPassword, /name="password"/u);
	assert.doesNotMatch(withPassword, /Use a password instead/u);

	// A password that fails shows the form again beside the provider, so no failure leaves a person stuck.
	const csrfPage = await world.get("/owner/login");
	const csrf = /name="_csrf" value="([^"]+)"/u.exec(await csrfPage.text())?.[1];
	assert.ok(csrf);
	const failed = await fetch(new URL("/owner/login", world.origin), {
		method: "POST", redirect: "manual",
		headers: { Accept: "text/html", Cookie: cookieOf(csrfPage, OWNER_CSRF_COOKIE_NAME) ?? "" },
		body: new URLSearchParams({ _csrf: csrf, signInName: "sam", password: "not the password" }),
	});
	assert.equal(failed.status, 401);
	const failedHtml = await failed.text();
	assert.match(failedHtml, /name="password"/u);
	assert.match(failedHtml, /Continue with Household/u);
})));

peopleTest("a-browser-back-from-the-service-too-late-gets-the-password-form-and-the-way-back", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const html = (url: URL, cookies: string) => fetch(url, { headers: { Accept: "text/html", Cookie: cookies }, redirect: "manual" });
	const isSignInFallback = async (response: Response, what: string) => {
		assert.equal(response.status, 400, what);
		assert.ok(!response.headers.getSetCookie().some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)), `${what}: no one is signed in`);
		const page = await response.text();
		assert.match(page, /name="password"/u, `${what}: the password form`);
		assert.match(page, /Continue with Household/u, `${what}: the way to try the service again`);
	};

	// A slow second step at the service outlasts the attempt.
	const slow = await world.authorize(await world.post("/owner/provider/login", {}), "sam");
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	try {
		mock.timers.tick(11 * 60 * 1000);
		await isSignInFallback(await html(slow.callback, slow.browser), "an attempt that ran out of time");
	} finally {
		mock.timers.reset();
	}
	// The same answer again, or one this browser never started, is no more use, and no more of a dead end.
	await isSignInFallback(await html(slow.callback, slow.browser), "an attempt already used");
	const elsewhere = await world.authorize(await world.post("/owner/provider/login", {}), "sam");
	await isSignInFallback(await html(elsewhere.callback, ""), "an attempt started in another browser");

	// Someone already signed in goes back to their sign-in settings, told it did not finish.
	const unknown = new URL(elsewhere.callback);
	unknown.searchParams.set("state", "x".repeat(43));
	const signedIn = await html(unknown, world.admin);
	assert.equal(signedIn.status, 303);
	assert.equal(locationOf(signedIn), "/settings/sign-in?link=invalid_provider_attempt");
})));

peopleTest("someone-the-provider-knows-but-nobody-invited-is-told-so-plainly", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const attempt = await world.authorize(await world.post("/owner/provider/login", {}), "maya");
	const refused = await fetch(attempt.callback, { headers: { Accept: "text/html", Cookie: attempt.browser }, redirect: "manual" });
	assert.equal(refused.status, 403);
	assert.ok(!refused.headers.getSetCookie().some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)), "no one is signed in");
	const html = await refused.text();
	// The words are the page's heading, in the page's own colour, with the one thing that can help.
	assert.match(html, /<h1[^>]*>\s*You don’t have a DataConnect here yet\.\s*<\/h1>/u);
	assert.match(html, /Ask an admin for an invite\./u);
	assert.doesNotMatch(html, /hosted-ui-error|role="alert"/u, "not an error message over a form");
	assert.doesNotMatch(html, /name="password"|name="signInName"/u, "no sign-in form under it");
	assert.doesNotMatch(html, /Not you\?/u);
	const actions = [...html.matchAll(/<button\b[^>]*>([^<]*)<\/button>/gu)].map((match) => match[1]);
	assert.deepEqual(actions, ["Use a different account"], "one action");
	const form = /<form[^>]*action="([^"]+)"/u.exec(html)?.[1];
	assert.equal(form, "/owner/provider/login");
	assert.match(html, /name="choose_account" value="1"/u, "it asks the provider to show its own account choice");
})));

peopleTest("turning-the-provider-off-names-anyone-left-with-no-way-in-and-refuses-until-resolved", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people, admin } = world;
	const sql = async (text: string, params: unknown[]) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	// Maya joined through the provider and has no password; nobody else depends on it.
	const maya = await people.createPerson({ isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_off", verifier: null });
	await sql("INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)", [fixture.issuer, "household-maya", maya.personId, fixture.clientId]);
	const config = async () => (await (await world.get("/owner/provider/config", admin)).json()) as {
		active: { revision: string } | null; providerOnlyPeople: string[];
	};
	const before = await config();
	assert.ok(before.active);
	assert.deepEqual(before.providerOnlyPeople, ["Maya"], "the page can name who would be left out");

	// Refused while anyone would be left with no way in; the provider keeps working.
	const refused = await world.post("/owner/provider/disable", { revision: before.active.revision, currentPassword: OWNER_PASSWORD }, admin);
	assert.equal(refused.status, 409);
	assert.deepEqual(await refused.json(), { error: { code: "provider_only_people" } });
	assert.match(await (await world.get("/owner/login")).text(), /Continue with Household/u);

	// A stale page cannot turn it off either.
	const stale = await world.post("/owner/provider/disable", { revision: "a-revision-nobody-has", currentPassword: OWNER_PASSWORD }, admin);
	assert.equal(stale.status, 409);
	assert.deepEqual(await stale.json(), { error: { code: "stale" } });

	// Maya gets a password: nobody is left out any more, and now it turns off.
	await sql("UPDATE people SET verifier_json = ? WHERE person_id = ?", [JSON.stringify(await createOwnerPasswordVerifier("maya has a password now")), maya.personId]);
	assert.deepEqual((await config()).providerOnlyPeople, []);
	const off = await world.post("/owner/provider/disable", { revision: before.active.revision, currentPassword: OWNER_PASSWORD }, admin);
	assert.equal(off.status, 204);
	assert.equal((await config()).active, null);
	assert.equal(((await (await world.get("/owner/provider")).json()) as { provider: unknown }).provider, null);
	assert.doesNotMatch(await (await world.get("/owner/login")).text(), /Continue with/u);
	assert.ok(await signInAs(world.origin, "maya", "maya has a password now"), "Maya signs in with her password");
	assert.ok(await signInAs(world.origin, "sam", OWNER_PASSWORD), "so does the admin");
	// Turning it off twice is a stale request, not a crash.
	assert.equal((await world.post("/owner/provider/disable", { revision: before.active.revision, currentPassword: OWNER_PASSWORD }, admin)).status, 409);
})));

peopleTest("turning-the-provider-off-needs-the-admins-password-not-just-their-session", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { people, admin } = world;
	const active = ((await (await world.get("/owner/provider/config", admin)).json()) as { active: { revision: string } | null }).active;
	assert.ok(active);
	const turnOff = (body: Record<string, string>, cookie?: string) => world.post("/owner/provider/disable", { revision: active.revision, ...body }, cookie);
	const stillOn = async () => ((await (await world.get("/owner/provider/config", admin)).json()) as { active: unknown }).active !== null;

	// A stolen admin session by itself, or with a guess, changes nothing.
	const bare = await turnOff({}, admin);
	assert.equal(bare.status, 401);
	assert.deepEqual(await bare.json(), { error: { code: "provider_link_password_required" } });
	assert.equal((await turnOff({ currentPassword: "not the admin password" }, admin)).status, 401);
	assert.equal(await stillOn(), true, "the provider is still on");
	// Another person's password is not the admin's.
	await people.createPerson({ isAdmin: false, name: "Lee", signInName: "lee", subjectId: "person_lee_off", verifier: await createOwnerPasswordVerifier("lee has a long password") });
	assert.equal((await turnOff({ currentPassword: "lee has a long password" }, admin)).status, 401);
	assert.equal(await stillOn(), true);
	// Nobody signed in, and a signed-in person who is not an admin, are refused before any password is read.
	assert.ok([401, 403, 404].includes((await turnOff({ currentPassword: OWNER_PASSWORD })).status));
	const lee = await signInAs(world.origin, "lee", "lee has a long password");
	assert.ok([401, 403, 404].includes((await turnOff({ currentPassword: "lee has a long password" }, lee)).status));
	assert.equal(await stillOn(), true);
	// The right password turns it off.
	assert.equal((await turnOff({ currentPassword: OWNER_PASSWORD }, admin)).status, 204);
	assert.equal(await stillOn(), false);
})));

peopleTest("a-person-can-unlink-the-provider-only-while-they-keep-a-password", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const sql = async (text: string, params: unknown[]) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	const password = "a password for kit";
	const kit = await people.createPerson({
		isAdmin: false, name: "Kit", signInName: "kit", subjectId: "person_kit_unlink", verifier: await createOwnerPasswordVerifier(password),
	});
	const maya = await people.createPerson({ isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_unlink", verifier: null });
	await sql("INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)", [fixture.issuer, "household-maya", maya.personId, fixture.clientId]);
	await sql("INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)", [fixture.issuer, "household-maya-other", kit.personId, fixture.clientId]);
	const state = async (cookie: string) => (await (await world.get("/owner/provider", cookie)).json()) as { linked?: boolean; hasPassword?: boolean };

	// The owner signed in with the install's password: the Connect page keeps its usual words for them, because it
	// names the button only for someone with no password. Turning the service on linked the owner's test sign-in, so
	// the owner is linked too.
	assert.deepEqual({ linked: (await state(world.admin)).linked, hasPassword: (await state(world.admin)).hasPassword }, { linked: true, hasPassword: true });

	// Maya has only the provider: it tells the page so, and the server refuses to take it away.
	const mayaSession = cookieOf(await world.providerSignIn("maya"), SESSION_COOKIE);
	assert.ok(mayaSession);
	assert.deepEqual({ linked: (await state(mayaSession)).linked, hasPassword: (await state(mayaSession)).hasPassword }, { linked: true, hasPassword: false });
	// She has no password to type, so the server refuses her; the store would refuse too, with the reason.
	assert.equal((await world.post("/owner/provider/unlink", { currentPassword: "" }, mayaSession)).status, 401);
	assert.equal((await state(mayaSession)).linked, true, "nothing was removed");
	const active = await readOidcConfig("active");
	assert.ok(active);
	assert.equal(await unlinkOidcIdentity(people, { revision: active.revision, person: maya, sessionHash: sessionHash(mayaSession), passwordBackedInstallOwner: null }), "no_other_way_in");

	// Kit has a password too: unlinking works, leaves the password, and is Kit's alone.
	const kitSession = await signInAs(world.origin, "kit", password);
	assert.deepEqual({ linked: (await state(kitSession)).linked, hasPassword: (await state(kitSession)).hasPassword }, { linked: true, hasPassword: true });
	// A stolen session alone, or with a guess, cannot take it away; nor can someone else's password.
	assert.equal((await world.post("/owner/provider/unlink", {}, kitSession)).status, 401);
	assert.equal((await world.post("/owner/provider/unlink", { currentPassword: "not kit's password" }, kitSession)).status, 401);
	assert.equal((await state(kitSession)).linked, true, "nothing was removed");
	assert.equal((await world.post("/owner/provider/unlink", { currentPassword: password }, kitSession)).status, 204);
	assert.equal((await state(kitSession)).linked, false);
	assert.equal((await state(mayaSession)).linked, true, "Maya's link was not touched");
	assert.ok(await signInAs(world.origin, "kit", password), "Kit still signs in with the password");
	assert.equal((await world.post("/owner/provider/unlink", { currentPassword: password }, kitSession)).status, 409, "a second unlink is a stale request");
	assert.equal((await world.post("/owner/provider/unlink", { currentPassword: password })).status, 401, "nobody signed in unlinks nothing");
})));

peopleTest("not-you-on-an-approval-signs-out-and-returns-to-the-same-request-as-someone-else", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people, admin } = world;
	const sql = async (text: string, params: unknown[]) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	const maya = await people.createPerson({ isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_switch", verifier: null });
	await sql("INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)", [fixture.issuer, "household-maya", maya.personId, fixture.clientId]);

	// Sam has an approval waiting: an app asked to read his data.
	const challenges = createConsentChallengeStore();
	const authorizeParams = {
		client_id: "https://app.example.test/client.json", code_challenge: "abc", code_challenge_method: "S256",
		redirect_uri: "https://app.example.test/callback", resource: null, response_type: "code", scope: null, state: "xyz",
	};
	const now = Date.now();
	await challenges.create(scopeFor(ownerSubject), {
		authorizeParams, client: { client_id: authorizeParams.client_id }, createdAt: now, expiresAt: now + 600_000,
		id: "cc_switch_test", renderModelInputs: {},
	});

	// The approval says whose it is, because several people share this install.
	const model = await fetch(new URL("/oauth/authorize/consent-challenges/cc_switch_test", world.origin), { headers: { Cookie: admin } });
	assert.equal(model.status, 200);
	const samName = (await people.findBySubject(ownerSubject))?.name;
	assert.ok(samName);
	assert.deepEqual(((await model.json()) as { approver?: unknown }).approver, { name: samName });

	// Only the person whose approval it is can use it to switch, and only with a real request behind it.
	assert.equal((await world.post("/owner/provider/switch", { challenge: "cc_switch_test" })).status, 401);
	assert.equal((await world.post("/owner/provider/switch", { challenge: "cc_nobody_has" }, admin)).status, 404);

	// "Not you?": this browser is signed out, and the provider is asked to show its own account choice.
	const started = await world.post("/owner/provider/switch", { challenge: "cc_switch_test" }, admin);
	assert.equal(started.status, 303);
	assert.equal(new URL(locationOf(started)).searchParams.get("prompt"), "login");
	assert.match(started.headers.getSetCookie().find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)) ?? "", /Max-Age=0|Expires=Thu, 01 Jan 1970/u, "the first person's session is cleared");
	assert.equal(((await (await world.get("/owner/provider", admin)).json()) as { linked?: boolean }).linked, undefined, "the old session no longer signs anyone in");

	// Maya picks her own account and lands back at the app's request, as herself, with nothing of Sam's.
	const attempt = await world.authorize(started, "maya");
	const finished = await world.get(attempt.callback, attempt.browser);
	assert.equal(finished.status, 303);
	const back = new URL(locationOf(finished), world.origin);
	assert.equal(back.pathname, "/oauth/authorize");
	assert.equal(back.searchParams.get("client_id"), authorizeParams.client_id);
	assert.equal(back.searchParams.get("state"), "xyz");
	const mayaSession = cookieOf(finished, SESSION_COOKIE);
	assert.ok(mayaSession);
	assert.equal(await challenges.readPending(scopeFor(maya.subjectId), "cc_switch_test"), null, "Sam's pending approval is not Maya's");
})));

/**
 * What happens at a statement inside a people write fence, while the server's clock is mocked (`mock.timers`, Date):
 * `before` runs just ahead of it, and `advanceMs` moves the clock on once it has been read. This stands in for a slow
 * statement without a real wait. PostgreSQL awaits inside its fence; SQLite's fence for these writes is synchronous,
 * so the store is wrapped in both forms and each backend uses its own.
 */
interface FenceStep {
	readonly match: RegExp;
	readonly before?: () => { sql: string; params: unknown[] };
	readonly advanceMs?: number;
}

function clockMovesInsideFence(people: PeopleStore, steps: readonly FenceStep[]): PeopleStore {
	const stepsFor = (sql: string) => steps.filter((step) => step.match.test(sql));
	return {
		...people,
		withPeopleWriteFence: (tables: Parameters<typeof people.withPeopleWriteFence>[0], body: Parameters<typeof people.withPeopleWriteFence>[1]) =>
			people.withPeopleWriteFence(tables, (tx) => body({
				...tx,
				query: async (sql: string, params?: readonly unknown[]) => {
					for (const step of stepsFor(sql)) {
						const first = step.before?.();
						if (first) await tx.exec(first.sql, first.params);
					}
					const rows = await tx.query(sql, params);
					for (const step of stepsFor(sql)) if (step.advanceMs) mock.timers.tick(step.advanceMs);
					return rows;
				},
			} as typeof tx)),
		withSqliteWriteFence: <T>(body: Parameters<typeof people.withSqliteWriteFence<T>>[0]) =>
			people.withSqliteWriteFence((tx) => body({
				...tx,
				query: (sql: string, params?: readonly unknown[]) => {
					for (const step of stepsFor(sql)) {
						const first = step.before?.();
						if (first) tx.exec(first.sql, first.params);
					}
					const rows = tx.query(sql, params);
					for (const step of stepsFor(sql)) if (step.advanceMs) mock.timers.tick(step.advanceMs);
					return rows;
				},
			} as typeof tx)),
	} as PeopleStore;
}

peopleTest("each-provider-route-acts-only-on-the-person-signed-in", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	// Maya and Ben both joined through the provider and have no password. Every route below acts on the person whose
	// session sends it, never on the other one, and neither can use the other's provider account, password or approval.
	const maya = await joinThroughProvider(world, "Maya", "maya");
	const ben = await joinThroughProvider(world, "Ben", "maya-other");
	const linked = async (session: string) => ((await (await world.get("/owner/provider", session)).json()) as { linked?: boolean }).linked;
	assert.equal(await linked(maya), true);
	assert.equal(await linked(ben), true);

	// A first password: Ben's request, finished with Maya's provider account, writes nothing for either of them.
	const benPasswordStart = await world.post("/owner/provider/password", {
		newPassword: FIRST_PASSWORD, confirmPassword: FIRST_PASSWORD, signInName: "ben",
	}, ben);
	assert.equal(benPasswordStart.status, 303);
	const wrongAccount = await world.authorize(benPasswordStart, "maya");
	const refusedPassword = await world.get(wrongAccount.callback, `${ben}; ${wrongAccount.browser}`);
	assert.equal(refusedPassword.status, 403);
	assert.deepEqual(await refusedPassword.json(), { error: { code: "provider_wrong_account" } });
	assert.equal((await readPerson(world, "Ben")).hasVerifier, false);
	assert.equal((await readPerson(world, "Maya")).hasVerifier, false);
	// Maya's own request, confirmed by her own account, gives a password to Maya and to no one else.
	const mayaPasswordStart = await world.post("/owner/provider/password", {
		newPassword: FIRST_PASSWORD, confirmPassword: FIRST_PASSWORD, signInName: "maya",
	}, maya);
	assert.equal(mayaPasswordStart.status, 303);
	const mayaPassword = await world.authorize(mayaPasswordStart, "maya");
	const added = await world.get(mayaPassword.callback, `${maya}; ${mayaPassword.browser}`);
	assert.equal(added.status, 200);
	assert.equal((await readPerson(world, "Maya")).hasVerifier, true);
	assert.equal((await readPerson(world, "Ben")).hasVerifier, false, "Ben still has only the provider");
	assert.equal(await sessionIsLive(ben), true, "Maya's new password did not sign Ben out");

	// Taking the provider out: Maya's password lets Maya take hers out, and Ben's stays. Ben has no password to type.
	const benUnlink = await world.post("/owner/provider/unlink", { currentPassword: FIRST_PASSWORD }, ben);
	assert.equal(benUnlink.status, 401, "Maya's password is not Ben's");
	assert.equal(await linked(ben), true);
	const mayaUnlink = await world.post("/owner/provider/unlink", { currentPassword: FIRST_PASSWORD }, maya);
	assert.equal(mayaUnlink.status, 204);
	assert.equal(await linked(maya), false);
	assert.equal(await linked(ben), true, "Ben's link is untouched");
	assert.equal((await world.providerSignIn("maya-other")).status, 303, "Ben still signs in with the provider");

	// Putting it back: Maya's link takes her own provider account, and cannot take Ben's.
	const mayaLinkStart = await world.post("/owner/provider/link", { currentPassword: FIRST_PASSWORD }, maya);
	assert.equal(mayaLinkStart.status, 303);
	const takeBens = await world.authorize(mayaLinkStart, "maya-other");
	const refusedLink = await world.get(takeBens.callback, `${maya}; ${takeBens.browser}`);
	assert.equal(refusedLink.status, 409);
	assert.deepEqual(await refusedLink.json(), { error: { code: "provider_identity_already_linked" } });
	assert.equal(await linked(maya), false);
	assert.equal(await linked(ben), true);
	const relink = await world.authorize(await world.post("/owner/provider/link", { currentPassword: FIRST_PASSWORD }, maya), "maya");
	assert.equal((await world.get(relink.callback, `${maya}; ${relink.browser}`)).status, 200);
	assert.equal(await linked(maya), true);

	// "Not you?": an approval waiting for Ben can be used to switch only by Ben. Maya's try leaves her signed in.
	const challenges = createConsentChallengeStore();
	const now = Date.now();
	const benPerson = await readPerson(world, "Ben");
	await challenges.create(scopeFor(benPerson.subjectId), {
		authorizeParams: {
			client_id: "https://app.example.test/client.json", code_challenge: "abc", code_challenge_method: "S256",
			redirect_uri: "https://app.example.test/callback", resource: null, response_type: "code", scope: null, state: "ben-state",
		},
		client: { client_id: "https://app.example.test/client.json" }, createdAt: now, expiresAt: now + 600_000,
		id: "cc_ben_switch", renderModelInputs: {},
	});
	const mayaSwitch = await world.post("/owner/provider/switch", { challenge: "cc_ben_switch" }, maya);
	assert.equal(mayaSwitch.status, 404, "an approval that is not hers does not exist for her");
	assert.equal(await sessionIsLive(maya), true);
	const benSwitch = await world.post("/owner/provider/switch", { challenge: "cc_ben_switch" }, ben);
	assert.equal(benSwitch.status, 303);
	assert.equal(await sessionIsLive(ben), false, "Ben's own switch signed Ben out");
	assert.equal(await sessionIsLive(maya), true);
})));

/** A signed-in person with a password, and a link attempt that is 599 s old: one second from its end. */
async function nearlyExpiredLink(world: World, name: string) {
	const password = `a password for ${name}`;
	await world.people.createPerson({
		isAdmin: false, name, signInName: name.toLowerCase(), subjectId: `person_${name.toLowerCase()}_deadline`,
		verifier: await createOwnerPasswordVerifier(password),
	});
	const session = await signInAs(world.origin, name.toLowerCase(), password);
	const start = await world.post("/owner/provider/link", { currentPassword: password }, session);
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	mock.timers.tick(599 * 1000);
	const attempt = await world.authorize(start, "maya");
	return { session, attempt, subjectId: `person_${name.toLowerCase()}_deadline` };
}

peopleTest("provider-link-exchange-is-cancelled-at-the-attempts-end", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture } = world;
	const { session, attempt } = await nearlyExpiredLink(world, "Maya");
	// The provider holds its token answer past the attempt's end: the exchange is cancelled, nothing is linked.
	const release = fixture.holdTokens();
	try {
		const late = await world.get(attempt.callback, `${session}; ${attempt.browser}`);
		assert.equal(late.status, 400);
		assert.deepEqual(await late.json(), { error: { code: "provider_verification_failed" } });
	} finally {
		release();
		mock.timers.reset();
	}
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya" }), false);

	// The same holds for a provider that never answers at all.
	const stuck = fixture.holdTokens();
	try {
		const oidc = await startOidc({ issuer: fixture.issuer, client_id: fixture.clientId, sealed_client_secret: null },
			`${world.origin}/owner/provider/callback`, "a-state");
		const began = Date.now();
		await assert.rejects(oidc.exchange("any-code", undefined, began + 300));
		assert.ok(Date.now() - began < 2_000, `the exchange gave up at the deadline, not at the request limit (${Date.now() - began} ms)`);
	} finally {
		stuck();
	}
})));

peopleTest("provider-link-whose-exchange-ends-after-the-cutoff-links-nothing", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture } = world;
	const { session, attempt } = await nearlyExpiredLink(world, "Maya");
	// The exchange itself finishes in time; the attempt's end passes while the provider's keys are still on the way.
	forgetProviderKeys();
	const release = fixture.holdKeys();
	const slow = world.get(attempt.callback, `${session}; ${attempt.browser}`);
	await release.arrived;
	mock.timers.tick(5 * 1000);
	release();
	const late = await slow;
	mock.timers.reset();
	assert.equal(late.status, 400);
	assert.deepEqual(await late.json(), { error: { code: "invalid_provider_attempt" } });
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya" }), false);
})));

peopleTest("provider-link-write-refuses-past-the-cutoff-even-after-a-wait-inside-the-fence", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const password = "a password for the slow write";
	await people.createPerson({
		isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_deadline",
		verifier: await createOwnerPasswordVerifier(password),
	});
	const maya = await signInAs(world.origin, "maya", password);
	const linkedMaya = () => isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya" });
	const active = await readOidcConfig("active");
	assert.ok(active);
	const input = {
		revision: active.revision, identity: { issuer: fixture.issuer, subject: "household-maya", email: null, name: null, contact: null },
		subjectId: "person_maya_deadline", sessionHash: sessionHash(maya),
	};

	// A statement inside the fence is slow, after the checks on the way in have passed: the insert still refuses.
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const slowPeople = clockMovesInsideFence(people, [{ match: /FROM people_oidc_identities WHERE issuer = \? AND person_id/u, advanceMs: 600 }]);
	try {
		assert.equal(await linkOidcIdentity(slowPeople, { ...input, deadline: Date.now() + 300 }), "expired");
		assert.equal(await linkedMaya(), false, "a write that ran past the cutoff left nothing behind");

		// Past the cutoff on the way in is refused too; inside it, the same write goes through, slow or not.
		assert.equal(await linkOidcIdentity(people, { ...input, deadline: Date.now() - 1 }), "expired");
		assert.equal(await linkOidcIdentity(slowPeople, { ...input, deadline: Date.now() + 5_000 }), "linked");
	} finally {
		mock.timers.reset();
	}
	assert.equal(await linkedMaya(), true);
})));

peopleTest("provider-link-deadline-uses-the-server-clock-alone-whatever-the-database-clock-says", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const password = "a password for split clocks";
	const active = await readOidcConfig("active");
	assert.ok(active);
	const person = async (name: string) => {
		await people.createPerson({
			isAdmin: false, name, signInName: name.toLowerCase(), subjectId: `person_${name.toLowerCase()}_split`,
			verifier: await createOwnerPasswordVerifier(password),
		});
		const session = await signInAs(world.origin, name.toLowerCase(), password);
		return {
			subject: `household-${name.toLowerCase()}-split`,
			input: (subject: string, deadline: number) => ({
				revision: active.revision, identity: { issuer: fixture.issuer, subject, email: null, name: null, contact: null },
				subjectId: `person_${name.toLowerCase()}_split`, sessionHash: sessionHash(session), deadline,
			}),
		};
	};
	const linked = (subject: string) => isOidcIdentityLinked({ issuer: fixture.issuer, subject });

	// The server clock runs past the deadline while the write waits; the database's clock (the real one) is
	// still before it. The server's clock alone decides: refused, and nothing is written.
	const ahead = await person("Ann");
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const jumpsPastDeadline = clockMovesInsideFence(people, [{ match: /FROM people_oidc_identities WHERE issuer = \? AND person_id/u, advanceMs: 120_000 }]);
	try {
		assert.equal(await linkOidcIdentity(jumpsPastDeadline, ahead.input(ahead.subject, Date.now() + 60_000)), "expired");
	} finally {
		mock.timers.reset();
	}
	assert.equal(await linked(ahead.subject), false, "the database's clock said there was time, the server's said there was not");

	// The server clock is an hour behind the database's. The deadline, set on the server's clock, is a minute
	// away; the database's clock is long past it. A good link is not refused for a clock it never used.
	const behind = await person("Ben");
	mock.timers.enable({ apis: ["Date"], now: Date.now() - 3_600_000 });
	try {
		assert.equal(await linkOidcIdentity(people, behind.input(behind.subject, Date.now() + 60_000)), "linked");
	} finally {
		mock.timers.reset();
	}
	assert.equal(await linked(behind.subject), true);
})));

peopleTest("provider-link-write-refuses-when-the-session-ends-first-during-a-slow-write", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const password = "a password for the expiring session";
	await people.createPerson({
		isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_session_end",
		verifier: await createOwnerPasswordVerifier(password),
	});
	const maya = await signInAs(world.origin, "maya", password);
	const active = await readOidcConfig("active");
	assert.ok(active);
	const hash = sessionHash(maya);
	// The session is live when it is read inside the fence and over before the insert, while the
	// attempt's own proof still has plenty of time left: the shorter of the two ends the write.
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const slowPeople = clockMovesInsideFence(people, [
		// The session is given one second left just before it is read, and read live ...
		{ match: /FROM owner_sessions s/u, before: () => ({ sql: "UPDATE owner_sessions SET expires_at = ? WHERE id_hash = ?", params: [Math.floor(Date.now() / 1000) + 1, hash] }) },
		// ... then a later read inside the fence is slow, so the session is over before the insert.
		{ match: /FROM people_oidc_identities WHERE issuer = \? AND oidc_subject/u, advanceMs: 1_600 },
	]);
	try {
		assert.equal(await linkOidcIdentity(slowPeople, {
			revision: active.revision, identity: { issuer: fixture.issuer, subject: "household-maya", email: null, name: null, contact: null },
			subjectId: "person_maya_session_end", sessionHash: hash, deadline: Date.now() + 60_000,
		}), "expired");
	} finally {
		mock.timers.reset();
	}
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya" }), false, "a session that ended mid-write left nothing behind");
})));

peopleTest("a-link-attempt-ends-600-seconds-after-the-password-however-slow-discovery-is", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const password = "a password for slow discovery";
	await people.createPerson({
		isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_slow_discovery",
		verifier: await createOwnerPasswordVerifier(password),
	});
	const session = await signInAs(world.origin, "maya", password);
	// The provider's discovery answer is slow: 599 s pass between the password check and the redirect, then the
	// person returns two seconds later. The password was typed 601 s ago, so nothing may be linked, even though
	// the attempt only began 2 s ago.
	const held = fixture.holdDiscovery();
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	try {
		const starting = world.post("/owner/provider/link", { currentPassword: password }, session);
		await held.arrived;
		mock.timers.tick(599 * 1000);
		held.release();
		const start = await starting;
		assert.equal(start.status, 303);
		const attempt = await world.authorize(start, "maya");
		mock.timers.tick(2 * 1000);
		const late = await world.get(attempt.callback, `${session}; ${attempt.browser}`);
		assert.equal(late.status, 400, "the password check's 600 s are over");
		assert.ok(!late.headers.getSetCookie().some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)));
	} finally {
		held.release();
		mock.timers.reset();
	}
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya" }), false, "nothing was linked");
})));

peopleTest("turning-the-provider-off-rechecks-the-admin-and-their-session-inside-the-fence", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { people, admin } = world;
	const sql = async (text: string, params: unknown[]) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	const password = "a password for the second admin";
	const kaiRecord = await people.createPerson({ isAdmin: true, name: "Kai", signInName: "kai", subjectId: "person_kai_off", verifier: await createOwnerPasswordVerifier(password) });
	const kai = await signInAs(world.origin, "kai", password);
	const hash = sessionHash(kai);
	const active = await readOidcConfig("active");
	assert.ok(active);
	const turnOff = () => disableOidc(people, { revision: active.revision, admin: kaiRecord, sessionHash: hash, passwordBackedInstallOwner: ownerSubject });
	const stillOn = async () => (await readOidcConfig("active")) !== null;

	// Each of these happens after the route's own checks and before the write: none may turn sign-in off.
	await sql("UPDATE people SET is_admin = 0 WHERE subject_id = ?", ["person_kai_off"]);
	assert.equal(await turnOff(), "admin_required", "demoted");
	await sql("UPDATE people SET is_admin = 1, paused_at = ? WHERE subject_id = ?", [Date.now(), "person_kai_off"]);
	assert.equal(await turnOff(), "admin_required", "paused");
	await sql("UPDATE people SET paused_at = NULL, removed_at = ? WHERE subject_id = ?", [Date.now(), "person_kai_off"]);
	assert.equal(await turnOff(), "admin_required", "taken out of the household");
	await sql("UPDATE people SET removed_at = NULL WHERE subject_id = ?", ["person_kai_off"]);
	await sql("UPDATE owner_sessions SET revoked_at = ? WHERE id_hash = ?", [Math.floor(Date.now() / 1000), hash]);
	assert.equal(await turnOff(), "admin_required", "signed out");
	await sql("UPDATE owner_sessions SET revoked_at = NULL, expires_at = ? WHERE id_hash = ?", [Math.floor(Date.now() / 1000) - 5, hash]);
	assert.equal(await turnOff(), "admin_required", "session over");
	// Someone else's session is not this admin's.
	await sql("UPDATE owner_sessions SET expires_at = ? WHERE id_hash = ?", [Math.floor(Date.now() / 1000) + 3600, hash]);
	assert.equal(await disableOidc(people, { revision: active.revision, admin: kaiRecord, sessionHash: sessionHash(admin), passwordBackedInstallOwner: ownerSubject }), "admin_required");
	assert.equal(await stillOn(), true, "sign-in is still on after every refusal");
	// With the admin and the session both live again it goes through.
	assert.equal(await turnOff(), "disabled");
	assert.equal(await stillOn(), false);
})));

/** The admin saves a configuration for the same provider with this client, tests it as Sam, and turns it on. */
async function turnOnWithClient(world: World, clientId: string): Promise<void> {
	const { admin, fixture } = world;
	fixture.registerClient(clientId);
	const saved = await world.post("/owner/provider/config", { issuer: fixture.issuer, clientId, label: "Household" }, admin);
	assert.equal(saved.status, 201);
	const { revision } = (await saved.json()) as { revision: string };
	const test = await world.authorize(await world.post("/owner/provider/test", { revision, currentPassword: OWNER_PASSWORD }, admin), "sam");
	const tested = await world.get(test.callback, `${admin}; ${test.browser}`);
	assert.equal(tested.status, 200);
	const testedRevision = ((await tested.json()) as { revision: string }).revision;
	assert.equal((await world.post("/owner/provider/enable", { revision: testedRevision }, admin)).status, 204);
}

peopleTest("a-new-client-at-the-same-provider-makes-members-link-again-and-keeps-the-admin-in", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { people } = world;
	const password = "a password for Maya";
	await people.createPerson({
		isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_new_client",
		verifier: await createOwnerPasswordVerifier(password),
	});
	const mayaSession = await signInAs(world.origin, "maya", password);
	const linked = async () => ((await (await world.get("/owner/provider", mayaSession)).json()) as { linked?: boolean }).linked;
	const link = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, mayaSession), "maya");
	assert.equal((await world.get(link.callback, `${mayaSession}; ${link.browser}`)).status, 200);
	assert.equal(await linked(), true);
	assert.equal((await world.providerSignIn("maya")).status, 303, "the first registration signs her in");

	// The admin registers another client at the same provider. It gives each person a different subject, so what
	// was linked under the first client names no one under the new one.
	await turnOnWithClient(world, "household-fixture-2");

	// The admin who changed the client is not locked out: their own link was made by the test.
	assert.equal((await world.providerSignIn("sam")).status, 303, "the admin still signs in with the new client");
	// Maya's old link is gone: she is not shown as linked, and the provider's new subject for her signs nobody in.
	assert.equal(await linked(), false, "a link made under the old client is not shown as linked");
	const stranger = await world.providerSignIn("maya");
	assert.notEqual(stranger.status, 303, "the new subject is nobody's until she links it");
	assert.equal(cookieOf(stranger, SESSION_COOKIE), undefined);
	assert.equal((await world.post("/owner/provider/unlink", { currentPassword: password }, mayaSession)).status, 409, "nothing to unlink");

	// She can link again, with her password, and then sign in with the new subject.
	const again = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, mayaSession), "maya");
	assert.equal((await world.get(again.callback, `${mayaSession}; ${again.browser}`)).status, 200);
	assert.equal(await linked(), true);
	assert.equal((await world.providerSignIn("maya")).status, 303);
	// The password works the whole time.
	assert.ok(await signInAs(world.origin, "maya", password));
})));

peopleTest("turning-the-provider-off-and-on-with-a-new-client-makes-members-link-again-but-the-same-client-keeps-links", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { admin, fixture, people } = world;
	const password = "a password for Maya";
	await people.createPerson({
		isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_off_on", verifier: await createOwnerPasswordVerifier(password),
	});
	const mayaSession = await signInAs(world.origin, "maya", password);
	const linked = async () => ((await (await world.get("/owner/provider", mayaSession)).json()) as { linked?: boolean }).linked;
	const link = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, mayaSession), "maya");
	assert.equal((await world.get(link.callback, `${mayaSession}; ${link.browser}`)).status, 200);
	const turnOff = async () => {
		const active = await readOidcConfig("active");
		assert.ok(active);
		assert.equal((await world.post("/owner/provider/disable", { revision: active.revision, currentPassword: OWNER_PASSWORD }, admin)).status, 204);
		assert.equal(await readOidcConfig("active"), null);
	};

	// Off and on with the same registration gives her sign-in back without asking twice.
	await turnOff();
	await turnOnWithClient(world, fixture.clientId);
	assert.equal(await linked(), true, "the same client keeps her link across off and on");
	assert.equal((await world.providerSignIn("maya")).status, 303);

	// Off and on with the same provider and a new client: her old link does not come back.
	await turnOff();
	await turnOnWithClient(world, "household-fixture-3");
	assert.equal((await world.providerSignIn("sam")).status, 303, "the admin signs in with the new client");
	assert.equal(await linked(), false, "a link made under the old client is not shown as linked");
	const stranger = await world.providerSignIn("maya");
	assert.notEqual(stranger.status, 303, "the new subject is nobody's until she links it");
	assert.equal(cookieOf(stranger, SESSION_COOKIE), undefined);
	const again = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, mayaSession), "maya");
	assert.equal((await world.get(again.callback, `${mayaSession}; ${again.browser}`)).status, 200);
	assert.equal(await linked(), true);
	assert.equal((await world.providerSignIn("maya")).status, 303);
	assert.ok(await signInAs(world.origin, "maya", password), "the password works the whole time");
})));

peopleTest("links-made-before-they-carried-a-client-stay-unproven-at-upgrade-whoever-they-belong-to", () => onConfiguredStorage(async (reopen) => {
	// An install that was already moved from one client to another before the column existed: take the column away,
	// as an install from before it has it, and start the server again.
	const sql = async (text: string, params: unknown[] = []) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	const clientOf = async (subject: string) => {
		const text = "SELECT client_id FROM people_oidc_identities WHERE oidc_subject = ?";
		const rows = isPostgresStorageBackend()
			? (await postgresQuery<{ client_id: string | null }>(text.replace("?", "$1"), [subject])).rows
			: getDb().prepare(text).all<{ client_id: string | null }>(subject);
		assert.equal(rows.length, 1, `${subject} has a link`);
		return rows[0]?.client_id;
	};
	const people = createPeopleStore();
	await people.adoptInstallOwner(ownerSubject);
	const owner = await people.findBySubject(ownerSubject);
	assert.ok(owner);
	const password = await createOwnerPasswordVerifier("a password for the upgrade test");
	// The old rule's guard stopped a change of client only while someone who was not removed had no password. It says
	// nothing of a person who was removed then and is restored now, and the database does not tell that person from
	// one who was never removed. So nothing stored proves which client an old link was made under: the upgrade gives
	// none of them one, and a link is proven later, by the person signing in through the service.
	const ada = await people.createPerson({ isAdmin: false, name: "Ada", signInName: "ada", subjectId: "person_ada_upgrade", verifier: null });
	const dee = await people.createPerson({ isAdmin: false, name: "Dee", signInName: null, subjectId: "person_dee_upgrade", verifier: password });
	const mia = await people.createPerson({ isAdmin: false, name: "Mia", signInName: "mia", subjectId: "person_mia_upgrade", verifier: password });
	const bo = await people.createPerson({ isAdmin: false, name: "Bo", signInName: "bo", subjectId: "person_bo_upgrade", verifier: null });
	// Taken out while the household moved to the new client, and put back since: the old rule let the move through.
	const cy = await people.createPerson({ isAdmin: false, name: "Cy", signInName: "cy", subjectId: "person_cy_upgrade", verifier: null });
	// The build that let the move through also put Cy back with no way in; this one refuses that
	// (a-removed-person-is-put-back-only-while-they-still-have-a-way-in), so the history is written as it was stored.
	await sql("UPDATE people SET removed_at = ? WHERE person_id = ?", [Math.floor(Date.now() / 1000), cy.personId]);
	await sql("UPDATE people SET removed_at = NULL WHERE person_id = ?", [cy.personId]);
	const link = (issuer: string, subject: string, personId: string) =>
		sql("INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id) VALUES (?, ?, ?)", [issuer, subject, personId]);
	const oldShape = async () => {
		await sql("DROP TABLE people_oidc_identities");
		await sql(`CREATE TABLE people_oidc_identities (
			issuer TEXT NOT NULL, oidc_subject TEXT NOT NULL,
			person_id TEXT NOT NULL REFERENCES people(person_id) ON DELETE CASCADE,
			PRIMARY KEY (issuer, oidc_subject), UNIQUE (issuer, person_id))`);
		await link("https://id.example.test", "ada-subject", ada.personId);
		await link("https://id.example.test", "dee-subject", dee.personId);
		await link("https://id.example.test", "mia-subject", mia.personId);
		await link("https://id.example.test", "owner-subject", owner.personId);
		await link("https://other.example.test", "bo-subject", bo.personId);
		await link("https://id.example.test", "cy-subject", cy.personId);
	};
	const subjects = ["ada-subject", "dee-subject", "mia-subject", "owner-subject", "bo-subject", "cy-subject"];

	// The provider is on with the client it moved to. No link made before the column has a client.
	await sql(
		"INSERT INTO people_oidc_config(slot, revision, issuer, client_id, label) VALUES ('active', 'upgrade-rev', 'https://id.example.test', 'client-now', 'Household')",
	);
	await oldShape();
	await reopen();
	for (const subject of subjects) assert.equal(await clientOf(subject), null, subject);
	// Starting again changes nothing, and a later client is never given to links made before it.
	await sql("UPDATE people_oidc_config SET client_id = 'client-later' WHERE slot = 'active'");
	await reopen();
	for (const subject of subjects) assert.equal(await clientOf(subject), null, subject);

	// With the provider off there is no client to take either.
	await sql("DROP TABLE people_oidc_config");
	await sql(`CREATE TABLE people_oidc_config (
		slot TEXT PRIMARY KEY CHECK (slot IN ('draft', 'active')), revision TEXT NOT NULL, issuer TEXT NOT NULL,
		client_id TEXT NOT NULL, sealed_client_secret TEXT, label TEXT NOT NULL,
		tested_person_id TEXT REFERENCES people(person_id) ON DELETE CASCADE, tested_oidc_subject TEXT,
		tested_session_id_hash TEXT, tested_until BIGINT, tested_name TEXT, tested_contact TEXT)`);
	await oldShape();
	await reopen();
	for (const subject of subjects) assert.equal(await clientOf(subject), null, subject);
}));

peopleTest("an-unproven-link-is-proven-by-the-persons-own-sign-in-under-the-active-client-and-by-nothing-else", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const sql = async (text: string, params: unknown[] = []) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	const clientOf = async (subject: string) => {
		const text = "SELECT client_id FROM people_oidc_identities WHERE oidc_subject = ?";
		const rows = isPostgresStorageBackend()
			? (await postgresQuery<{ client_id: string | null }>(text.replace("?", "$1"), [subject])).rows
			: getDb().prepare(text).all<{ client_id: string | null }>(subject);
		assert.equal(rows.length, 1, `${subject} has a link`);
		return rows[0]?.client_id;
	};
	const access = (action: "remove" | "restore", name: string) => {
		const person = joined.get(name);
		assert.ok(person);
		return changePersonAccess({ action, actorSubject: ownerSubject, targetPersonId: person.personId });
	};
	const joined = new Map<string, PersonRecord>();
	// Two people who joined through the service and have no password, as installs from before links carried a client have.
	await joinThroughProvider(world, "Maya", "maya");
	await joinThroughProvider(world, "Ben", "maya-other");
	for (const person of await people.list()) joined.set(person.name, person);
	await sql("UPDATE people_oidc_identities SET client_id = NULL WHERE issuer = ?", [fixture.issuer]);
	assert.equal(await clientOf("household-maya"), null);

	// One person's sign-in proves that person's link and no one else's.
	const maya = await world.providerSignIn("maya");
	assert.equal(maya.status, 303, "an unproven link signs its person in when the service proves the same subject");
	assert.ok(cookieOf(maya, SESSION_COOKIE));
	assert.equal(await clientOf("household-maya"), fixture.clientId, "her link is now proven under the active client");
	assert.equal(await clientOf("household-maya-other"), null, "Ben's link is not touched by Maya's sign-in");

	// A link nobody can sign in with (made for a subject the provider no longer issues) is never promoted by anyone's
	// sign-in. This is the person taken out while the household changed client, and put back.
	await sql(
		"INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id) VALUES (?, ?, ?)",
		[fixture.issuer, "household-zed-under-an-earlier-client", (await people.createPerson({
			isAdmin: false, name: "Zed", signInName: null, subjectId: "person_zed_earlier_client", verifier: null,
		})).personId],
	);
	assert.equal(await clientOf("household-zed-under-an-earlier-client"), null);

	// A person who is not active cannot be signed in, and the attempt proves nothing.
	assert.equal((await access("remove", "Maya Other")).kind, "changed");
	const away = await world.providerSignIn("maya-other");
	assert.notEqual(away.status, 303);
	assert.equal(cookieOf(away, SESSION_COOKIE), undefined);
	assert.equal(await clientOf("household-maya-other"), null, "a person who is out is not proven by a sign-in");
	assert.equal((await access("restore", "Maya Other")).kind, "changed");
	assert.equal((await world.providerSignIn("maya-other")).status, 303);
	assert.equal(await clientOf("household-maya-other"), fixture.clientId);
	assert.equal(await clientOf("household-zed-under-an-earlier-client"), null, "the link for a subject nobody proved stays unproven");
})));

peopleTest("an-old-link-from-another-client-is-never-proven-by-a-sign-in-under-the-new-one", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture } = world;
	const clientOf = async (subject: string) => {
		const text = "SELECT client_id FROM people_oidc_identities WHERE oidc_subject = ?";
		const rows = isPostgresStorageBackend()
			? (await postgresQuery<{ client_id: string | null }>(text.replace("?", "$1"), [subject])).rows
			: getDb().prepare(text).all<{ client_id: string | null }>(subject);
		assert.equal(rows.length, 1, `${subject} has a link`);
		return rows[0]?.client_id;
	};
	const sql = async (text: string, params: unknown[] = []) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	await joinThroughProvider(world, "Maya", "maya");
	// The link names the subject the first client had for her. Then the household moves to a client that gives her
	// another one, and the old link, which carries no client, must not be taken for the new client's.
	await sql("UPDATE people_oidc_identities SET client_id = NULL WHERE oidc_subject = ?", ["household-maya"]);
	await sql("UPDATE people_oidc_identities SET oidc_subject = ? WHERE oidc_subject = ?", ["household-maya-from-client-one", "household-maya"]);
	assert.equal(await clientOf("household-maya-from-client-one"), null);
	const stranger = await world.providerSignIn("maya");
	assert.notEqual(stranger.status, 303, "the provider's subject for her under this client is not the one the old link has");
	assert.equal(cookieOf(stranger, SESSION_COOKIE), undefined);
	assert.equal(await clientOf("household-maya-from-client-one"), null, "an old link is never given the active client");
	void fixture;
})));

peopleTest("an-unproven-link-is-a-persons-way-in-until-it-is-proven-and-saving-the-same-client-keeps-it", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { admin, fixture } = world;
	const sql = async (text: string, params: unknown[] = []) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	// Maya joined through the service before links carried a client, and has no password: her one way in is a link
	// with no client, which her next sign-in through the service proves.
	await joinThroughProvider(world, "Maya", "maya");
	await sql("UPDATE people_oidc_identities SET client_id = NULL WHERE oidc_subject = ?", ["household-maya"]);
	const config = async () => (await (await world.get("/owner/provider/config", admin)).json()) as {
		active: { revision: string } | null; providerOnlyPeople: string[];
	};
	const before = await config();
	assert.ok(before.active);
	assert.deepEqual(before.providerOnlyPeople, ["Maya Rivera"], "the page names her as left with no way in");

	// Turning the service off would leave her with no way in.
	const off = await world.post("/owner/provider/disable", { revision: before.active.revision, currentPassword: OWNER_PASSWORD }, admin);
	assert.equal(off.status, 409);
	assert.deepEqual(await off.json(), { error: { code: "provider_only_people" } });

	// So would moving to a new client.
	fixture.registerClient("household-fixture-new");
	const saved = await world.post("/owner/provider/config", { issuer: fixture.issuer, clientId: "household-fixture-new", label: "Household" }, admin);
	const { revision } = (await saved.json()) as { revision: string };
	const test = await world.authorize(await world.post("/owner/provider/test", { revision, currentPassword: OWNER_PASSWORD }, admin), "sam");
	const testedRevision = ((await (await world.get(test.callback, `${admin}; ${test.browser}`)).json()) as { revision: string }).revision;
	const moved = await world.post("/owner/provider/enable", { revision: testedRevision }, admin);
	assert.equal(moved.status, 409);
	assert.deepEqual(await moved.json(), { error: { code: "provider_only_people" } });

	// Saving the same client again, as for a new name on the button, keeps her link, and she still gets in.
	await turnOnWithClient(world, fixture.clientId);
	const signedIn = await world.providerSignIn("maya");
	assert.equal(signedIn.status, 303, "her link survives a save of the same client");
	assert.ok(cookieOf(signedIn, SESSION_COOKIE));
	assert.deepEqual((await config()).providerOnlyPeople, ["Maya Rivera"], "proven now, and still her only way in");
})));

peopleTest("settings-says-an-unproven-link-waits-for-the-next-sign-in-through-the-service", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const sql = async (text: string, params: unknown[] = []) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	const password = "a password for Maya";
	const maya = await people.createPerson({
		isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_waits", verifier: await createOwnerPasswordVerifier(password),
	});
	const session = await signInAs(world.origin, "maya", password);
	const state = async () => (await (await world.get("/owner/provider", session)).json()) as { linked?: boolean; waiting?: boolean };
	assert.deepEqual(
		{ linked: (await state()).linked, waiting: (await state()).waiting }, { linked: false, waiting: false }, "no link at all",
	);
	// The link's stored email is what People shows while it waits: it sits on the same row that sign-in matches,
	// by the service's subject and never by email.
	await sql(
		"INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, contact) VALUES (?, ?, ?, ?)",
		[fixture.issuer, "household-maya", maya.personId, "maya-stored@household.invalid"],
	);
	const unproven = await state();
	assert.equal(unproven.linked, false, "an unproven link is not shown as linked");
	assert.equal(unproven.waiting, true, "it waits for her next sign-in through the service");
	// The same fact in People, read the way the page reads it on each load.
	const roster = async () => {
		const list = await (await world.get("/owner/people?view=management", world.admin)).json() as {
			activeSignInService: string | null;
			people: Array<{ id: string; signInContact: string | null; signInMethod: string; signInWays: { password: boolean; service: string | null } }>;
		};
		const entry = list.people.find((person) => person.id === maya.personId);
		// People's method line is said from these: the service set up here, and her two ways in.
		assert.equal(list.activeSignInService, "Household");
		return { contact: entry?.signInContact, method: String(entry?.signInMethod), ways: entry?.signInWays };
	};
	const waits = async (because: string) => {
		const row = await roster();
		assert.equal(row.contact, "maya-stored@household.invalid", `${because}: the email shown is the waiting link's own`);
		assert.match(row.method, /^Password and .*Household.* \(waiting for their next sign-in\)$/u, `${because}: still waiting`);
		assert.deepEqual(row.ways, { password: true, service: "waiting" }, `${because}: her password, and a link that waits`);
	};
	await waits("before any sign-in");
	// Nothing but her own sign-in through the service proves it: not her password, and not another account at the
	// service that has her email but another subject.
	await signInAs(world.origin, "maya", password);
	await waits("after a sign-in with her password");
	await world.providerSignIn("maya-other");
	await waits("after a sign-in by another account with the same email");
	assert.equal((await world.providerSignIn("maya")).status, 303);
	const proven = await state();
	assert.equal(proven.linked, true);
	assert.equal(proven.waiting, false);
	// The very next read of People names the service with no mark, and shows what the service said this time.
	const after = await roster();
	assert.match(after.method, /Household/u);
	assert.doesNotMatch(after.method, /waiting/u);
	assert.equal(after.contact, "maya@household.invalid");
	assert.deepEqual(after.ways, { password: true, service: "proven" });
	await sql("UPDATE people_oidc_identities SET client_id = NULL WHERE oidc_subject = ?", ["household-maya"]);
	assert.match((await roster()).method, /\(waiting for their next sign-in\)$/u);
})));

peopleTest("a-link-from-an-older-client-is-replaced-when-the-person-links-again-and-never-blocks-anyone", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const sql = async (text: string, params: unknown[] = []) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	const holderOf = async (subject: string) => {
		const text = "SELECT p.name FROM people_oidc_identities i JOIN people p ON p.person_id = i.person_id WHERE i.oidc_subject = ?";
		return isPostgresStorageBackend()
			? (await postgresQuery<{ name: string }>(text.replace("?", "$1"), [subject])).rows.map((row) => row.name)
			: getDb().prepare(text).all<{ name: string }>(subject).map((row) => row.name);
	};
	const password = "a password for Maya";
	const maya = await people.createPerson({
		isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_stale", verifier: await createOwnerPasswordVerifier(password),
	});
	const zed = await people.createPerson({
		isAdmin: false, name: "Zed", signInName: "zed", subjectId: "person_zed_stale", verifier: await createOwnerPasswordVerifier(password),
	});
	const stale = (subject: string, personId: string, client: string | null) =>
		sql("INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)", [fixture.issuer, subject, personId, client]);

	// Zed's link, made under an older client, holds the subject Alex is now invited under. It names no one under the
	// active client, so it does not stop Alex joining, and Alex's link replaces it. (A link with no client does stop
	// it: a-link-with-no-client-is-its-persons-way-in-and-nobody-else-can-take-its-subject.)
	await stale("household-maya-other", zed.personId, "an-older-client");
	const alex = await joinThroughProvider(world, "Alex", "maya-other");
	assert.ok(alex);
	assert.deepEqual(await holderOf("household-maya-other"), ["Maya Other"]);

	// Maya's old link is to a subject the provider issued to another client. The page does not show her as linked,
	// Add is allowed, and linking replaces the old one instead of running into it.
	await stale("household-maya-old-client", maya.personId, "an-older-client");
	const mayaSession = await signInAs(world.origin, "maya", password);
	const linked = async () => ((await (await world.get("/owner/provider", mayaSession)).json()) as { linked?: boolean }).linked;
	assert.equal(await linked(), false);
	const first = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, mayaSession), "maya");
	assert.equal((await world.get(first.callback, `${mayaSession}; ${first.browser}`)).status, 200);
	assert.equal(await linked(), true);
	assert.deepEqual(await holderOf("household-maya-old-client"), [], "the older subject is gone");
	assert.equal((await world.providerSignIn("maya")).status, 303);

	// A link with no client at all, to the very subject she proves now, waits for her next sign-in through the service,
	// which proves it. Linking again over such a link is no obstacle either.
	await sql("UPDATE people_oidc_identities SET client_id = NULL WHERE oidc_subject = ?", ["household-maya"]);
	assert.equal(await linked(), false);
	assert.equal((await world.providerSignIn("maya")).status, 303, "her own sign-in through the service proves the link");
	assert.equal(await linked(), true);
	await sql("UPDATE people_oidc_identities SET client_id = NULL WHERE oidc_subject = ?", ["household-maya"]);
	const again = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, mayaSession), "maya");
	assert.equal((await world.get(again.callback, `${mayaSession}; ${again.browser}`)).status, 200);
	assert.equal(await linked(), true);
	assert.deepEqual(await holderOf("household-maya"), ["Maya"]);
	assert.equal((await world.providerSignIn("maya")).status, 303);
})));

peopleTest("every-place-that-asks-whether-a-link-counts-gives-the-same-answer", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const sql = async (text: string, params: unknown[] = []) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	const password = "a password for Maya";
	// An admin, so that the reader meant for admins can be asked too.
	const maya = await people.createPerson({
		isAdmin: true, name: "Maya", signInName: "maya", subjectId: "person_maya_readers", verifier: await createOwnerPasswordVerifier(password),
	});
	const active = await readOidcConfig("active");
	assert.ok(active);
	const identity = { issuer: fixture.issuer, subject: "household-maya" };
	const access = async (action: "remove" | "restore") =>
		assert.equal((await changePersonAccess({ action, actorSubject: ownerSubject, targetPersonId: maya.personId })).kind, "changed");

	// Each reader of "does this person's link count at the active provider", asked about the same stored row. The
	// settings page is read with a session of Maya's own while she is in; a real sign-in through the service is asked
	// last, because proving an unproven link is what it does.
	const readers = async (out: boolean) => {
		const settings = out ? null : await (await world.get("/owner/provider", await signInAs(world.origin, "maya", password))).json() as { linked?: boolean; waiting?: boolean };
		const listed = (await listActiveOidcSubjects(active.revision, systemScope("test: the People roster"))).get(maya.subjectId);
		const answers: Record<string, boolean> = {
			"settings says linked": settings?.linked === true,
			"settings says waiting for the next sign-in": settings?.waiting === true,
			"sign-in finds the person": (await findOidcLoginSubject(identity, active.revision)) === maya.subjectId,
			"the subject is taken": await isOidcIdentityLinked(identity),
			"People says linked": listed?.proven === true,
			"People says waiting": listed?.proven === false,
			"the admin check": await hasActiveOidcLink(active.revision, maya.subjectId),
			"the person's own link": await isPersonLinkedToActiveOidc(active.revision, maya),
			"the person's link is waiting": await isPersonWaitingOnActiveOidc(active.revision, maya),
		};
		const attempt = await world.authorize(await world.post("/owner/provider/login", {}), "maya");
		const back = await world.get(attempt.callback, attempt.browser);
		answers["a sign-in through the service issues a session"] = back.status === 303 && cookieOf(back, SESSION_COOKIE) !== undefined;
		return answers;
	};
	const counted = ["settings says linked", "sign-in finds the person", "the subject is taken", "People says linked", "the admin check", "the person's own link", "a sign-in through the service issues a session"];
	// Sign-in takes a link with no client for the active client's, so its subject is taken too.
	const waiting = ["settings says waiting for the next sign-in", "sign-in finds the person", "the subject is taken", "People says waiting", "the person's link is waiting", "a sign-in through the service issues a session"];
	// A person taken out keeps their link for when they are put back, and it signs no one in meanwhile.
	const keptWhileOut = ["the subject is taken", "People says linked", "the person's own link"];
	for (const [state, client, out, restored, yes] of [
		["made under the active client", fixture.clientId, false, false, counted],
		["made under another client", "an-older-client", false, false, []],
		["made before links carried a client", null, false, false, waiting],
		["made under the active client, person taken out", fixture.clientId, true, false, keptWhileOut],
		["made under the active client, person taken out and put back", fixture.clientId, false, true, counted],
		["made under the client before a change, person taken out across it and put back", "an-older-client", false, true, []],
		["made before links carried a client, person taken out and put back", null, false, true, waiting],
	] as const) {
		await sql("INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)", [identity.issuer, identity.subject, maya.personId, client]);
		if (out || restored) await access("remove");
		if (restored) await access("restore");
		const answers = await readers(out);
		assert.deepEqual(answers, Object.fromEntries(Object.keys(answers).map((reader) => [reader, (yes as readonly string[]).includes(reader)])), state);
		if (out) await access("restore");
		await sql("DELETE FROM people_oidc_identities WHERE person_id = ?", [maya.personId]);
	}
})));

peopleTest("a-link-with-no-client-is-its-persons-way-in-and-nobody-else-can-take-its-subject", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const sql = async (text: string, params: unknown[] = []) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	const linksTo = async (subject: string) => {
		const text = "SELECT p.name, i.client_id FROM people_oidc_identities i JOIN people p ON p.person_id = i.person_id WHERE i.oidc_subject = ?";
		return isPostgresStorageBackend()
			? (await postgresQuery<{ name: string; client_id: string | null }>(text.replace("?", "$1"), [subject])).rows
			: getDb().prepare(text).all<{ name: string; client_id: string | null }>(subject);
	};
	// Zed joined through the service before links carried a client and has no password: the link is Zed's only way
	// in, and sign-in takes it for the active client's.
	await joinThroughProvider(world, "Zed", "maya-other");
	await sql("UPDATE people_oidc_identities SET client_id = NULL WHERE oidc_subject = ?", ["household-maya-other"]);
	const zedsLink = [{ name: "Maya Other", client_id: null }];

	// Someone invited who comes back from the service with that subject is told it already has a DataConnect here.
	const joining = await world.authorize(await world.post("/owner/provider/invite", { token: await world.invite("Alex") }), "maya-other");
	const refused = await world.get(joining.callback, joining.browser);
	assert.equal(refused.status, 409);
	assert.deepEqual(await refused.json(), { error: { code: "provider_identity_already_linked" } });
	// The join itself, should it get past that check, is refused the same way and drops nothing.
	const active = await readOidcConfig("active");
	assert.ok(active);
	const joined = await redeemPeopleInvite({
		token: await world.invite("Alex"),
		provider: { issuer: fixture.issuer, subject: "household-maya-other", revision: active.revision, contact: null, name: null },
	});
	assert.equal(joined.kind, "identity_taken");
	assert.deepEqual(await linksTo("household-maya-other"), zedsLink, "the join keeps Zed's link");

	// Someone signed in with a password cannot link it to their own sign-in either.
	const password = "a password for Maya";
	await people.createPerson({
		isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_no_client", verifier: await createOwnerPasswordVerifier(password),
	});
	const mayaSession = await signInAs(world.origin, "maya", password);
	const linking = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, mayaSession), "maya-other");
	assert.equal((await world.get(linking.callback, `${mayaSession}; ${linking.browser}`)).status, 409);
	assert.deepEqual(await linksTo("household-maya-other"), zedsLink, "linking keeps Zed's link");

	// Zed still gets in, and that sign-in proves the link.
	const zed = await world.providerSignIn("maya-other");
	assert.equal(zed.status, 303);
	assert.ok(cookieOf(zed, SESSION_COOKIE));
	assert.deepEqual(await linksTo("household-maya-other"), [{ name: "Maya Other", client_id: fixture.clientId }]);
})));

peopleTest("a-removed-person-is-put-back-only-while-they-still-have-a-way-in", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { admin, fixture, people } = world;
	const sql = async (text: string, params: unknown[] = []) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	// Maya joined through the service and has no password. She is taken out, then the household moves to a new
	// client. A person taken out is not counted as left with no way in, so the move goes through, and her link, made
	// under the old client, goes with it.
	await joinThroughProvider(world, "Maya", "maya");
	const maya = (await people.list()).find((person) => person.name === "Maya Rivera");
	assert.ok(maya);
	const access = (action: "remove" | "restore") => world.post(`/owner/people/${maya.personId}/access`, { action }, admin);
	assert.equal((await access("remove")).status, 204);
	await turnOnWithClient(world, "household-fixture-new");

	// Putting her back would report success and leave her shut out, so it is refused and she stays out.
	const restore = await access("restore");
	assert.equal(restore.status, 409);
	assert.deepEqual(((await restore.json()) as { error: { code: string; message: string } }).error, {
		code: "person_has_no_way_in",
		message: "This person could not sign in if restored: they have no password, and the sign-in service they used is no longer set up here.",
	});
	assert.notEqual((await people.findBySubject(maya.subjectId))?.removedAt, null);
	// Her row still says how she signs in: that she has no way to.
	assert.equal(await rosterWords(world, maya.personId), NO_WAY_IN);

	// With a link under the client that is on (which gives her its own subject), she is put back and gets in.
	await sql(
		"INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)",
		[fixture.issuer, "household-maya@household-fixture-new", maya.personId, "household-fixture-new"],
	);
	assert.equal((await access("restore")).status, 204);
	assert.equal((await people.findBySubject(maya.subjectId))?.removedAt, null);
	assert.equal(await rosterWords(world, maya.personId), "Signs in with Household");
	assert.equal((await world.providerSignIn("maya")).status, 303);
})));

peopleTest("a-person-can-take-the-provider-out-only-while-their-password-works-at-the-sign-in-page", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const sql = async (text: string, params: unknown[] = []) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	const password = "a password for Dee";
	const dee = await people.createPerson({
		isAdmin: false, name: "Dee", signInName: "dee", subjectId: "person_dee_unlink_name", verifier: await createOwnerPasswordVerifier(password),
	});
	await sql("INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)", [fixture.issuer, "household-maya", dee.personId, fixture.clientId]);
	const session = await signInAs(world.origin, "dee", password);
	const active = await readOidcConfig("active");
	assert.ok(active);
	const unlink = () => unlinkOidcIdentity(people, { revision: active.revision, person: dee, sessionHash: sessionHash(session), passwordBackedInstallOwner: null });

	// With several people the password page finds a person only by sign-in name. A stored password for someone with
	// none is no way in, so taking the provider out would lock them out.
	await sql("UPDATE people SET sign_in_name = NULL WHERE person_id = ?", [dee.personId]);
	assert.equal(await unlink(), "no_other_way_in");
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya" }), true);
	await sql("UPDATE people SET sign_in_name = ? WHERE person_id = ?", ["dee", dee.personId]);
	assert.equal(await unlink(), "unlinked");
})));

peopleTest("an-admin-who-joined-through-the-provider-and-was-promoted-gets-back-in-from-the-server-by-person-id", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { people } = world;
	// What redeeming a provider invite really makes: a person with no sign-in name and no password. Promoting them needs neither.
	const joSession = await joinThroughProvider(world, "Jo", "maya");
	const jo = (await people.list()).find((person) => person.name === "Maya Rivera");
	assert.ok(jo);
	assert.equal(jo.signInName, null);
	assert.equal(jo.hasVerifier, false);
	assert.equal((await setPersonAdmin(ownerSubject, jo.personId, true)).kind, "changed");
	const passwordStore = createOwnerPasswordVerifierStore();
	const reset = (extra: { signInName?: string; person?: PersonRecord; newSignInName?: string }) =>
		resetAdminPassword({ installOwnerSubjectId: ownerSubject, newPassword: "jo's first password, set on the server", passwordStore, people, ...extra });
	const signIn = (name: string, password: string) => fetch(new URL("/owner/login", world.origin), {
		method: "POST", body: JSON.stringify({ signInName: name, password }),
		headers: { Accept: "application/json", "Content-Type": "application/json" }, redirect: "manual",
	});
	const refusedWith = (reason: string) => (error: unknown) => error instanceof AdminResetRefusedError && error.reason === reason;

	// The provider is down, and there is no name to type: the person id finds them. Each refusal writes nothing.
	await world.fixture.close();
	await assert.rejects(reset({ person: jo }), refusedWith("sign_in_name_needed"));
	await assert.rejects(reset({ person: jo, newSignInName: "Bad Name!" }), refusedWith("sign_in_name_invalid"));
	await assert.rejects(reset({ person: jo, newSignInName: "sam" }), refusedWith("sign_in_name_taken"));
	await assert.rejects(reset({ person: { ...jo, subjectId: "person_nobody_subject" }, newSignInName: "jo" }), refusedWith("unknown_person"));
	const kit = await people.createPerson({ isAdmin: false, name: "Kit", signInName: "kit", subjectId: "person_kit_by_id", verifier: null });
	await assert.rejects(reset({ person: kit, newSignInName: "kit2" }), refusedWith("not_admin"));
	const untouched = (await people.list()).find((person) => person.personId === jo.personId);
	assert.equal(untouched?.hasVerifier, false);
	assert.equal(untouched?.signInName, null);

	// A household that demotes, pauses or takes the person out after the command chose them, before it writes, is not
	// overridden: nothing is given to them and their session stays as it was. The store decides this in the write.
	const sql = async (text: string, params: unknown[] = []) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	for (const [what, change, undo] of [
		["demoted", "UPDATE people SET is_admin = 0 WHERE person_id = ?", "UPDATE people SET is_admin = 1 WHERE person_id = ?"],
		["paused", "UPDATE people SET paused_at = 1 WHERE person_id = ?", "UPDATE people SET paused_at = NULL WHERE person_id = ?"],
		["taken out", "UPDATE people SET removed_at = 1 WHERE person_id = ?", "UPDATE people SET removed_at = NULL WHERE person_id = ?"],
	] as const) {
		const changesBeforeWrite: typeof passwordStore = {
			...passwordStore,
			resetAdminCredential: async (write) => {
				await sql(change, [jo.personId]);
				return passwordStore.resetAdminCredential(write);
			},
		};
		await assert.rejects(
			resetAdminPassword({ installOwnerSubjectId: ownerSubject, newPassword: "a password that is never written", passwordStore: changesBeforeWrite, people, person: jo, newSignInName: "jo" }),
			refusedWith("changed_meanwhile"),
			what,
		);
		await sql(undo, [jo.personId]);
		const after: PersonRecord | undefined = (await people.list()).find((person) => person.personId === jo.personId);
		assert.equal(after?.hasVerifier, false, `${what}: no password was written`);
		assert.equal(after?.signInName, null, `${what}: no name was written`);
		assert.equal(await sessionIsLive(joSession), true, `${what}: their session was not ended`);
	}

	await reset({ person: jo, newSignInName: "Jo" });
	assert.equal(await sessionIsLive(joSession), false, "the reset signs the admin's old sessions out");
	assert.equal((await signIn("jo", "jo's first password, set on the server")).status, 302, "the admin signs in by name with the new password");
	assert.equal((await signIn("jo", "jo has no other password")).status, 401);
	assert.equal((await people.findBySignInName("kit"))?.hasVerifier, false, "nobody else was given a password");

	// Jo changes their own password after a second reset was decided on, before it writes: theirs stands.
	const theirs = "jo's own password, chosen meanwhile";
	const theirVerifier = JSON.stringify(await createOwnerPasswordVerifier(theirs));
	const josSession = await signInAs(world.origin, "jo", "jo's first password, set on the server");
	const changedBeforeWrite: typeof passwordStore = {
		...passwordStore,
		resetAdminCredential: async (write) => {
			await sql("UPDATE people SET verifier_json = ? WHERE person_id = ?", [theirVerifier, jo.personId]);
			return passwordStore.resetAdminCredential(write);
		},
	};
	await assert.rejects(
		resetAdminPassword({ installOwnerSubjectId: ownerSubject, newPassword: "a second reset that is never written", passwordStore: changedBeforeWrite, people, signInName: "jo" }),
		refusedWith("changed_meanwhile"),
	);
	assert.equal((await signIn("jo", theirs)).status, 302, "the password Jo chose still works");
	assert.equal((await signIn("jo", "a second reset that is never written")).status, 401);
	assert.equal(await sessionIsLive(josSession), true, "nothing was signed out");

	// A name is only for someone who has none.
	await assert.rejects(reset({ person: jo, newSignInName: "jo-again" }), refusedWith("already_named"));
	// The command line says the same thing: a name or --person, never both, and nothing it does not know.
	assert.deepEqual(parseResetArguments(["--person", "person_x", "--new-sign-in-name", "jo"]), { newSignInName: "jo", personId: "person_x", signInName: undefined });
	assert.deepEqual(parseResetArguments(["kit"]), { newSignInName: undefined, personId: undefined, signInName: "kit" });
	assert.throws(() => parseResetArguments(["kit", "--person", "person_x"]), /not both/u);
	assert.throws(() => parseResetArguments(["--person"]), /needs a value/u);
	assert.throws(() => parseResetArguments(["--force"]), /Unknown option/u);
})));

peopleTest("with-an-environment-password-the-server-command-resets-another-admin-but-not-the-first", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { people } = world;
	// This world's first admin signs in with the environment password, as an install configured that way does.
	await joinThroughProvider(world, "Jo", "maya");
	const jo = (await people.list()).find((person) => person.name === "Maya Rivera");
	const owner = await people.findBySubject(ownerSubject);
	assert.ok(jo && owner);
	assert.equal((await setPersonAdmin(ownerSubject, jo.personId, true)).kind, "changed");
	const environment = { PDPP_OWNER_PASSWORD: OWNER_PASSWORD };
	await world.fixture.close();

	// The first admin's way in is the environment password, so the command asks for none and prints a one-time code.
	const refused = await runResetCommand(["--person", owner.personId], environment);
	assert.equal(refused.code, 0, refused.output);
	assert.match(refused.output, /PDPP_OWNER_PASSWORD is set[\s\S]*One-time code: \S+/u);
	assert.doesNotMatch(refused.output, /New owner password/u);

	// Any other admin is reset as usual: the provider is down and Jo has neither a name nor a password.
	const password = "jo's password, set with the server command";
	const reset = await runResetCommand(["--person", jo.personId, "--new-sign-in-name", "jo"], environment, password);
	assert.equal(reset.code, 0, reset.output);
	assert.match(reset.output, /Owner password reset/u);
	const signIn = (name: string, submitted: string) => fetch(new URL("/owner/login", world.origin), {
		method: "POST", body: JSON.stringify({ signInName: name, password: submitted }),
		headers: { Accept: "application/json", "Content-Type": "application/json" }, redirect: "manual",
	});
	assert.equal((await signIn("jo", password)).status, 302, "Jo signs in by name with the new password");
	const recoveryCode = /New recovery code: (\S+)/u.exec(reset.output)?.[1];
	const recovered = await fetch(new URL("/owner/recover", world.origin), {
		method: "POST", body: JSON.stringify({ newPassword: "jo's password, set with the code", recoveryCode, signInName: "jo" }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
	});
	assert.equal(recovered.status, 200, "the code the command printed is Jo's");
	assert.equal((await people.findBySubject(ownerSubject))?.hasVerifier, owner.hasVerifier, "the first admin's password is not touched");
})));

/**
 * Runs `pdpp reset-owner-password` the way a server's operator does: its own process, in a terminal (it reads
 * passwords only from one), on this test's storage. Each password prompt is answered with `password` when given.
 */
async function runResetCommand(args: string[], environment: Record<string, string>, password?: string): Promise<{ code: number | null; output: string }> {
	const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
	const quote = (word: string) => `'${word.replace(/'/gu, "'\\''")}'`;
	const command = [process.execPath, "--import", "tsx", join(packageDirectory, "cli", "index.ts"), "reset-owner-password", ...args].map(quote).join(" ");
	const child = spawn("script", ["-q", "-e", "-f", "-c", command, "/dev/null"], {
		cwd: packageDirectory,
		env: { ...process.env, PDPP_DATABASE_URL: "", DATABASE_URL: "", PDPP_DB_PATH: "", ...storageForCommands, ...environment },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let output = "";
	let answered = 0;
	const read = (chunk: Buffer) => {
		output += chunk.toString("utf8");
		const prompts = output.match(/owner password: /gu)?.length ?? 0;
		for (; password !== undefined && answered < prompts; answered += 1) child.stdin.write(`${password}\r`);
	};
	child.stdout.on("data", read);
	child.stderr.on("data", read);
	const [code] = await once(child, "exit") as [number | null];
	child.stdin.end();
	return { code, output };
}

peopleTest("unlinking-rechecks-the-live-session-inside-the-fence", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { admin, fixture, people } = world;
	const sql = async (text: string, params: unknown[]) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	const password = "a password for Kit";
	const kit = await people.createPerson({
		isAdmin: false, name: "Kit", signInName: "kit", subjectId: "person_kit_unlink_session", verifier: await createOwnerPasswordVerifier(password),
	});
	await sql("INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)", [fixture.issuer, "household-maya", kit.personId, fixture.clientId]);
	const session = await signInAs(world.origin, "kit", password);
	const hash = sessionHash(session);
	const active = await readOidcConfig("active");
	assert.ok(active);
	const unlink = (via: PeopleStore = people, as = hash) =>
		unlinkOidcIdentity(via, { revision: active.revision, person: kit, sessionHash: as, passwordBackedInstallOwner: null });
	const stillLinked = () => isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya" });
	const now = () => Math.floor(Date.now() / 1000);

	// Signed out, or over, after the route's own checks and before the write: nothing is taken out.
	await sql("UPDATE owner_sessions SET revoked_at = ? WHERE id_hash = ?", [now(), hash]);
	assert.equal(await unlink(), "session_ended", "signed out");
	await sql("UPDATE owner_sessions SET revoked_at = NULL, expires_at = ? WHERE id_hash = ?", [now() - 5, hash]);
	assert.equal(await unlink(), "session_ended", "session over");
	// Someone else's session is not Kit's.
	await sql("UPDATE owner_sessions SET expires_at = ? WHERE id_hash = ?", [now() + 3600, hash]);
	assert.equal(await unlink(people, sessionHash(admin)), "session_ended");
	assert.equal(await stillLinked(), true, "the link is still there after every refusal");

	// A sign-out that lands between the route's checks and the write, inside the fence itself, still wins.
	const racing = clockMovesInsideFence(people, [{
		match: /FROM owner_sessions s/u,
		before: () => ({ sql: "UPDATE owner_sessions SET revoked_at = ? WHERE id_hash = ?", params: [now(), hash] }),
	}]);
	assert.equal(await unlink(racing), "session_ended", "signed out while the write waited");
	assert.equal(await stillLinked(), true);

	// With the session live again it goes through.
	await sql("UPDATE owner_sessions SET revoked_at = NULL WHERE id_hash = ?", [hash]);
	assert.equal(await unlink(), "unlinked");
	assert.equal(await stillLinked(), false);
})));

peopleTest("password-sign-in-works-while-the-provider-lookup-fails",() => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const rename = async (from: string, to: string) => {
		const sql = `ALTER TABLE ${from} RENAME TO ${to}`;
		if (isPostgresStorageBackend()) await postgresQuery(sql, []);
		else getDb().prepare(sql).run();
	};
	await rename("people_oidc_config", "people_oidc_config_away");
	try {
		for (const path of ["/owner/login", "/owner/login?method=password"]) {
			const page = await world.get(path);
			assert.equal(page.status, 200, `${path} still renders with the provider lookup failing`);
			const html = await page.text();
			assert.match(html, /name="password"/u);
			assert.doesNotMatch(html, /Continue with/u);
		}
		assert.ok(await signInAs(world.origin, "", OWNER_PASSWORD), "a password still signs in");
	} finally {
		await rename("people_oidc_config_away", "people_oidc_config");
	}
})));

peopleTest("provider-key-rotation-costs-one-key-fetch-and-an-unknown-key-is-refused", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture } = world;
	forgetProviderKeys();
	const fetchedBy = async (signIn: () => Promise<Response>) => {
		const before = fixture.jwksRequests();
		const response = await signIn();
		return { response, fetched: fixture.jwksRequests() - before };
	};
	// One clock for the server and the provider, so the key-refresh window can be crossed without waiting.
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const afterRefreshWindow = () => mock.timers.tick(6 * 1000);

	const ordinary = await fetchedBy(() => world.providerSignIn("sam"));
	assert.equal(ordinary.response.status, 303);
	assert.equal(ordinary.fetched, 1, "a first sign-in reads the provider's keys once");
	const again = await fetchedBy(() => world.providerSignIn("sam"));
	assert.equal(again.response.status, 303);
	assert.equal(again.fetched, 0, "the next sign-in reuses them");

	// The provider rotates to a new key id. A sign-in after the refresh window picks it up, with one fetch.
	fixture.rotateKey();
	afterRefreshWindow();
	const rotated = await fetchedBy(() => world.providerSignIn("sam"));
	assert.equal(rotated.response.status, 303, "a new key id signs people in without a restart");
	assert.equal(rotated.fetched, 1);

	// A key id the provider never published is refused, and the server does not fetch keys in a loop for it.
	afterRefreshWindow();
	fixture.setFault("unknown-kid");
	const unknown = await fetchedBy(() => world.providerSignIn("sam"));
	assert.equal(unknown.response.status, 400);
	assert.deepEqual(await unknown.response.json(), { error: { code: "provider_verification_failed" } });
	assert.equal(unknown.fetched, 1, "an unknown key id costs one key fetch");
	let spent = 0;
	for (let i = 0; i < 4; i++) {
		const more = await fetchedBy(() => world.providerSignIn("sam"));
		assert.equal(more.response.status, 400);
		spent += more.fetched;
	}
	assert.equal(spent, 0, "more attempts with it inside the refresh window cost no further fetch");
	fixture.setFault("none");
	mock.timers.reset();
})));

peopleTest("people-signing-in-together-share-one-fetch-of-the-providers-keys", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture } = world;
	forgetProviderKeys();
	const attempts = await Promise.all(
		Array.from({ length: 5 }, async () => await world.authorize(await world.post("/owner/provider/login", {}), "sam")),
	);
	const before = fixture.jwksRequests();
	const release = fixture.holdKeys();
	const pending = attempts.map((attempt) => world.get(attempt.callback, attempt.browser));
	await release.arrived;
	assert.equal(fixture.jwksRequests() - before, 1, "five sign-ins waiting on the keys made one request");
	release();
	for (const response of await Promise.all(pending)) assert.equal(response.status, 303);
	assert.equal(fixture.jwksRequests() - before, 1);
})));

peopleTest("a-new-test-provider-on-an-earlier-ones-port-is-checked-with-its-own-keys", async () => {
	const signInAt = async (providerPort?: number) => {
		let port = 0;
		await onConfiguredStorage(() => withProviderWorld(async (world) => {
			port = Number(new URL(world.fixture.issuer).port);
			assert.equal((await world.providerSignIn("sam")).status, 303);
		}, { providerPort }));
		return port;
	};
	// Another program can take the port once the first provider lets it go; then a new pair is tried.
	for (let tries = 1; ; tries += 1) {
		const port = await signInAt();
		try {
			assert.equal(await signInAt(port), port);
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || tries === 5) throw error;
		}
	}
});

peopleTest("the-password-page-never-waits-on-the-providers-settings", () => {
	let reads = 0;
	return onConfiguredStorage(() => withProviderWorld(async (world) => {
		reads = 0;
		const started = Date.now();
		const explicit = await world.get("/owner/login?method=password");
		assert.equal(explicit.status, 200);
		assert.match(await explicit.text(), /name="password"/u);
		assert.ok(Date.now() - started < 1_000, `an explicit password request answered at once (${Date.now() - started} ms)`);
		assert.equal(reads, 0, "an explicit password request did not read the provider's settings");

		// Everywhere else the read is bounded: a read that never settles is given up on.
		const plain = Date.now();
		const page = await world.get("/owner/login");
		assert.equal(page.status, 200);
		const html = await page.text();
		assert.match(html, /name="password"/u);
		assert.doesNotMatch(html, /Continue with/u);
		assert.ok(reads >= 1, "the plain page tried the read");
		assert.ok(Date.now() - plain < 4_000, `the plain page gave up on the read (${Date.now() - plain} ms)`);

		// A wrong password puts the form back, also without waiting on the read for ever.
		const wrong = Date.now();
		const refused = await fetch(new URL("/owner/login", world.origin), {
			method: "POST", body: JSON.stringify({ password: "not the password" }),
			headers: { Accept: "text/html", "Content-Type": "application/json" }, redirect: "manual",
		});
		assert.equal(refused.status, 401);
		assert.match(await refused.text(), /name="password"/u);
		assert.ok(Date.now() - wrong < 4_000, `the refusal page gave up on the read (${Date.now() - wrong} ms)`);
	}, { readProviderLabel: () => { reads += 1; return new Promise(() => undefined); } }));
});

/** Someone invited by name who joined through the provider: no password and no sign-in name, one session. */
async function joinThroughProvider(world: World, name: string, person: Person): Promise<string> {
	const joining = await world.authorize(await world.post("/owner/provider/invite", { token: await world.invite(name) }), person);
	const proof = await (await world.get(joining.callback, joining.browser)).json() as { confirmation: string };
	const joined = await world.post("/owner/provider/confirm", { confirmation: proof.confirmation }, joining.browser);
	assert.equal(joined.status, 303);
	const session = cookieOf(joined, SESSION_COOKIE);
	assert.ok(session);
	// A person who joins takes the name the service gives them in place of the one on their invitation.
	joinedAs.set(name, SERVICE_NAMES[person] ?? name);
	return session;
}

const SERVICE_NAMES: Record<string, string> = { maya: "Maya Rivera", "maya-other": "Maya Other" };
const joinedAs = new Map<string, string>();

const FIRST_PASSWORD = "a first password for a provider person";

function addPassword(world: World, session: string | undefined, body: Record<string, unknown> = {}) {
	return world.post("/owner/provider/password", {
		newPassword: FIRST_PASSWORD, confirmPassword: FIRST_PASSWORD, signInName: "maya", ...body,
	}, session);
}

/** The method line People shows on a person's row, from the roster the page reads: the real route's facts, in its words. */
async function rosterWords(world: World, personId: string): Promise<string | null> {
	const list = await (await world.get("/owner/people?view=management", world.admin)).json() as {
		activeSignInService: string | null;
		people: Array<{ id: string; signInWays: SignInWays }>;
	};
	const entry = list.people.find((person) => person.id === personId);
	assert.ok(entry, "the person is on the roster");
	return signInWayWords(entry.signInWays, list.activeSignInService);
}

async function readPerson(world: World, name: string) {
	const person = (await world.people.list()).find((candidate) => candidate.name === (joinedAs.get(name) ?? name));
	assert.ok(person, `${name} exists`);
	return person;
}

async function sessionIsLive(cookie: string): Promise<boolean> {
	return (await getOwnerSessionStore().readSession(sessionHash(cookie), Math.floor(Date.now() / 1000))) !== null;
}

peopleTest("a-person-with-no-password-adds-one-once-the-provider-confirms-it-is-them", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await joinThroughProvider(world, "Maya", "maya");
	const otherDevice = cookieOf(await world.providerSignIn("maya"), SESSION_COOKIE);
	assert.ok(otherDevice);
	const before = await readPerson(world, "Maya");
	assert.equal(before.hasVerifier, false);
	assert.equal(before.signInName, null, "joining through the provider gives no sign-in name");

	// Her page is told, plainly, that she has no password of her own to change.
	const state = await (await world.get("/owner/password", maya)).json() as { source: string };
	assert.equal(state.source, "provider");
	const change = await world.post("/owner/password/change", { currentPassword: "none", newPassword: FIRST_PASSWORD }, maya);
	assert.equal(change.status, 409);
	assert.equal(((await change.json()) as { error: { code: string } }).error.code, "owner_password_provider_only");

	// No current password is asked for; the provider is asked for a fresh sign-in instead.
	const start = await addPassword(world, maya);
	assert.equal(start.status, 303, await start.clone().text());
	const asked = new URL(locationOf(start));
	assert.equal(asked.searchParams.get("prompt"), "login");
	assert.equal(asked.searchParams.get("max_age"), "0");
	assert.equal((await readPerson(world, "Maya")).hasVerifier, false, "nothing is written before the provider answers");
	const attempt = await world.authorize(start, "maya");
	assert.equal((await readPerson(world, "Maya")).hasVerifier, false);

	const added = await world.get(attempt.callback, `${maya}; ${attempt.browser}`);
	assert.equal(added.status, 200, await added.clone().text());
	assert.deepEqual(await added.json(), { added: true });
	const after = await readPerson(world, "Maya");
	assert.equal(after.hasVerifier, true);
	assert.equal(after.signInName, "maya", "the name was written with the password");

	// The same store path as the admin's first-password reset: her other signed-in devices are signed out, this one stays.
	assert.equal(await sessionIsLive(maya), true, "the browser she did it in stays signed in");
	assert.equal(await sessionIsLive(otherDevice), false, "her other signed-in devices are signed out");
	assert.equal(((await (await world.get("/owner/password", maya)).json()) as { source: string }).source, "app");
	assert.ok(await signInAs(world.origin, "maya", FIRST_PASSWORD), "the password and name sign her in");
	assert.equal((await world.providerSignIn("maya")).status, 303, "the provider still signs her in");
})));

const NEW_PASSWORD = "a new password after she forgot hers";

async function passwordSignsIn(world: World, signInName: string, password: string): Promise<boolean> {
	const login = await fetch(new URL("/owner/login", world.origin), {
		method: "POST", body: JSON.stringify({ password, signInName }),
		headers: { Accept: "application/json", "Content-Type": "application/json" }, redirect: "manual",
	});
	return login.status < 400;
}

/** Maya, who joined through the provider and then added a password: the person who can forget one and still get in. */
async function mayaWithAPassword(world: World): Promise<string> {
	const maya = await joinThroughProvider(world, "Maya", "maya");
	const first = await world.authorize(await addPassword(world, maya), "maya");
	assert.equal((await world.get(first.callback, `${maya}; ${first.browser}`)).status, 200);
	assert.equal(((await (await world.get("/owner/password", maya)).json()) as { source: string }).source, "app");
	return maya;
}

peopleTest("a-person-who-forgot-her-password-sets-a-new-one-once-the-provider-confirms-it-is-them", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await mayaWithAPassword(world);
	const otherDevice = cookieOf(await world.providerSignIn("maya"), SESSION_COOKIE);
	assert.ok(otherDevice);
	const person = await readPerson(world, "Maya");
	const insertToken = (tokenId: string, kind: string) => sqlOn(
		"INSERT INTO tokens(token_id, subject_id, client_id, token_kind, revoked, created_at) VALUES (?, ?, 'test', ?, ?, ?)",
		[tokenId, person.subjectId, kind, isPostgresStorageBackend() ? false : 0, new Date().toISOString()],
	);
	await insertToken("token_maya_script", "owner");
	await insertToken("token_maya_app", "client");

	// Her session alone is not proof: the old password is not asked for, a sign-in with the provider made now is.
	const change = await world.post("/owner/password/change", { currentPassword: "she forgot it", newPassword: NEW_PASSWORD }, maya);
	assert.equal(change.status, 401, "Change password still needs the old one");
	const start = await addPassword(world, maya, { newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD, signInName: "" });
	assert.equal(start.status, 303, await start.clone().text());
	const asked = new URL(locationOf(start));
	assert.equal(asked.searchParams.get("prompt"), "login");
	assert.equal(asked.searchParams.get("max_age"), "0");
	const attempt = await world.authorize(start, "maya");
	assert.ok(await signInAs(world.origin, "maya", FIRST_PASSWORD), "nothing is written before the provider answers");

	const replaced = await fetch(new URL(attempt.callback, world.origin), {
		headers: { Cookie: `${maya}; ${attempt.browser}`, Accept: "text/html" }, redirect: "manual",
	});
	assert.equal(replaced.status, 303);
	assert.equal(replaced.headers.get("Location"), `/owner/login?return_to=${encodeURIComponent("/settings/sign-in?password=replaced")}`);
	assert.ok(await signInAs(world.origin, "maya", NEW_PASSWORD), "the new password signs her in");
	assert.equal(await passwordSignsIn(world, "maya", FIRST_PASSWORD), false, "the forgotten one no longer does");
	assert.equal((await readPerson(world, "Maya")).signInName, "maya", "her sign-in name is kept");
	// What the reset words say: every device is signed out, this browser too, and script tokens end; approved apps keep going.
	assert.equal(await sessionIsLive(maya), false, "the browser she did it in is signed out too");
	assert.equal(await sessionRevoked(otherDevice), true, "her other device is signed out");
	assert.equal(await ownerTokenRevoked("token_maya_script"), true, "access for her scripts and tools ends");
	assert.equal(await ownerTokenRevoked("token_maya_app"), false, "an app she approved keeps its access");
	// The request was spent: a replay, even from a new session of hers, sets nothing.
	const fresh = await signInAs(world.origin, "maya", NEW_PASSWORD);
	const again = await world.get(attempt.callback, `${fresh}; ${attempt.browser}`);
	assert.equal(again.status, 400);
	assert.ok(await signInAs(world.origin, "maya", NEW_PASSWORD));
})));

peopleTest("a-new-password-without-the-old-one-needs-a-fresh-sign-in-by-the-same-person-within-five-minutes", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await mayaWithAPassword(world);
	await joinThroughProvider(world, "Alex", "maya-other");
	const replace = (session: string) => addPassword(world, session, { newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
	const unchanged = async (why: string) => {
		assert.ok(await signInAs(world.origin, "maya", FIRST_PASSWORD), `${why}: her password is unchanged`);
		assert.equal(await passwordSignsIn(world, "maya", NEW_PASSWORD), false, why);
	};

	// A provider that answers with a sign-in from an hour ago (a stale session at the provider) is not proof.
	world.fixture.setFault("stale-auth-time");
	try {
		const stale = await world.authorize(await replace(maya), "maya");
		const refused = await world.get(stale.callback, `${maya}; ${stale.browser}`);
		assert.equal(refused.status, 400);
		assert.deepEqual(await refused.json(), { error: { code: "provider_verification_failed" } });
	} finally {
		world.fixture.setFault("none");
	}
	await unchanged("an old provider sign-in");
	assert.equal(await sessionIsLive(maya), true, "a refusal signs nobody out");

	// Another person's provider account is not hers.
	const other = await world.authorize(await replace(maya), "maya-other");
	const wrong = await world.get(other.callback, `${maya}; ${other.browser}`);
	assert.equal(wrong.status, 403);
	assert.deepEqual(await wrong.json(), { error: { code: "provider_wrong_account" } });
	await unchanged("another person's account");

	// A return after five minutes is refused and stays spent; one inside five minutes works. The server's clock stands
	// still from before the attempt starts, so the minutes between start and return are the ones ticked here and not
	// the real time the provider round trip takes (a slow runner took over the margin of one second).
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	try {
		const late = await world.authorize(await replace(maya), "maya");
		mock.timers.tick(301 * 1000);
		const tooLate = await world.get(late.callback, `${maya}; ${late.browser}`);
		assert.equal(tooLate.status, 400);
		assert.deepEqual(await tooLate.json(), { error: { code: "invalid_provider_attempt" } });
		await unchanged("a late return");
		assert.equal((await world.get(late.callback, `${maya}; ${late.browser}`)).status, 400, "and stays spent");
		const inTime = await world.authorize(await replace(maya), "maya");
		mock.timers.tick(299 * 1000);
		assert.equal((await world.get(inTime.callback, `${maya}; ${inTime.browser}`)).status, 200, "a return inside five minutes is accepted");
	} finally {
		mock.timers.reset();
	}
	assert.ok(await signInAs(world.origin, "maya", NEW_PASSWORD));
})));

peopleTest("the-forgot-password-page-puts-the-sign-in-service-way-below-the-device-sentence", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const forgotPage = async () => {
		const page = await fetch(new URL("/owner/recover", world.origin), { headers: { Accept: "text/html" }, redirect: "manual" });
		assert.equal(page.status, 200);
		return await page.text();
	};
	// One person, the admin, whose password is the server's environment password, with the service linked to them:
	// a new password cannot be set through the service, so the page does not offer it. It takes a one-time code from the server.
	const active = await readOidcConfig("active");
	assert.ok(active);
	const owner = await world.people.findBySubject(ownerSubject);
	assert.ok(owner);
	assert.equal(await isPersonLinkedToActiveOidc(active.revision, owner), true, "the admin's own service account is linked");
	const alone = await forgotPage();
	assert.doesNotMatch(alone, /Sign in with Household|Set a new password|Use your recovery code/u);
	assert.match(alone, /Forgot it\? The password is set where DataConnect was installed\. Change it there\./u);

	// Several people, but nobody whose password DataConnect keeps (the admin's is the environment's, Maya signs in only
	// through the service): only the admin's one-time code can work, so only that is offered.
	const maya = await joinThroughProvider(world, "Maya", "maya");
	const nobody = await forgotPage();
	assert.doesNotMatch(nobody, /Sign in with Household|Set a new password|Use your recovery code|name="newPassword"/u);
	assert.match(nobody, /Use a one-time code[\s\S]*If you run this server/u);

	// Maya adds a password DataConnect keeps, with the service linked to her. The page still cannot know who forgot,
	// so the service way says when it works, without naming anyone.
	const first = await world.authorize(await addPassword(world, maya), "maya");
	assert.equal((await world.get(first.callback, `${maya}; ${first.browser}`)).status, 200);
	// A password added through the service comes with no recovery code. The page does not tell that.
	const serviceOnly = await forgotPage();
	assert.match(serviceOnly, /Sign in with Household/u);
	assert.match(serviceOnly, /Use your recovery code/u);
	await world.people.setRecoveryCodeHash((await readPerson(world, "Maya")).subjectId, hashRecoveryCode("maya-saved-code"));
	const html = await forgotPage();
	const withoutToken = (page: string) => page.replace(/name="_csrf" value="[^"]+"/gu, "");
	assert.equal(withoutToken(html), withoutToken(serviceOnly), "the page is the same once Maya has a code");
	// The device sentence is never the last word while a service is linked: the way through the service follows it.
	const device = html.indexOf("A device that is still signed in keeps working. It can’t set a new password without the old one.");
	const code = html.indexOf("Use your recovery code");
	const service = html.indexOf("Sign in with Household");
	const lost = html.indexOf("If you run this server");
	assert.ok(device > -1, "the device sentence is shown");
	assert.ok(code > device && service > code && lost > service, "device sentence, recovery code, sign-in service, then the server's own way");
	assert.match(html, /<form class="hosted-ui-surface" method="POST" action="\/owner\/provider\/login">/u);
	assert.match(html, /name="return_to" value="\/settings\/sign-in"/u);
	assert.match(html, /If you also sign in with Household, sign in with it, then open Settings, then My sign-in\. Choose Set a new password if it is there\./u);
	assert.doesNotMatch(html, /and choose Set a new password\./u, "no promise the page cannot keep for whoever is reading");
})));

peopleTest("the-forgot-password-page-offers-each-way-only-when-it-can-work-for-someone-who-can-sign-in", async () => {
	const ways = /Sign in with Household|Set a new password|Use your recovery code|action="\/owner\/recover"/u;
	const forgotPage = async (world: World) => {
		const page = await fetch(new URL("/owner/recover", world.origin), { headers: { Accept: "text/html" }, redirect: "manual" });
		assert.equal(page.status, 200);
		return await page.text();
	};
	// One person, the admin, whose password the desktop app supplies, with the service linked to them: neither the
	// service nor a recovery code can set a new password, so the page sends them to the desktop app instead.
	await onConfiguredStorage(() => withProviderWorld(async (world) => {
		const active = await readOidcConfig("active");
		assert.ok(active);
		const owner = await world.people.findBySubject(ownerSubject);
		assert.ok(owner);
		assert.equal(await isPersonLinkedToActiveOidc(active.revision, owner), true, "control: the admin's service account is linked");
		const alone = await forgotPage(world);
		assert.doesNotMatch(alone, ways);
		assert.match(alone, /Open DataConnect on this computer, then go to Settings and choose My sign-in\./u);
	}, { desktopPassword: true }));

	await onConfiguredStorage(() => withProviderWorld(async (world) => {
		const setState = (subjectId: string, paused: boolean, removed: boolean) => sqlOn(
			"UPDATE people SET paused_at = ?, removed_at = ? WHERE subject_id = ? RETURNING subject_id",
			[paused ? 1 : null, removed ? 1 : null, subjectId],
		);
		// Lee has a password DataConnect keeps but no service account; the service is linked only to the admin, whose
		// password is the environment's. A recovery code can work for Lee; the service cannot work for anyone.
		await world.people.createPerson({ isAdmin: false, name: "Lee", signInName: "lee", subjectId: "person_lee_ways", verifier: await createOwnerPasswordVerifier("lee has a long password") });
		await world.people.setRecoveryCodeHash("person_lee_ways", hashRecoveryCode("lee-saved-code"));
		const codeOnly = await forgotPage(world);
		assert.match(codeOnly, /Use your recovery code/u);
		assert.doesNotMatch(codeOnly, /Sign in with Household|Set a new password/u, "a service linked to nobody it could help is not offered");

		// Maya joins through the service and adds a password DataConnect keeps: now the service way can work for her.
		const maya = await joinThroughProvider(world, "Maya", "maya");
		const first = await world.authorize(await addPassword(world, maya), "maya");
		assert.equal((await world.get(first.callback, `${maya}; ${first.browser}`)).status, 200);
		const mayaSubject = (await readPerson(world, "Maya")).subjectId;
		assert.match(await forgotPage(world), /Sign in with Household/u, "control: the service way shows while it can work for Maya");

		// A paused or removed person cannot sign in, so no way is offered for their account.
		for (const [state, paused, removed] of [["paused", true, false], ["removed", false, true]] as const) {
			await setState(mayaSubject, paused, removed);
			const withoutMaya = await forgotPage(world);
			assert.doesNotMatch(withoutMaya, /Sign in with Household|Set a new password/u, `Maya is ${state}`);
			assert.match(withoutMaya, /Use your recovery code/u, `Lee can still use a code while Maya is ${state}`);
			await setState("person_lee_ways", paused, removed);
			assert.doesNotMatch(await forgotPage(world), /Sign in with Household|Set a new password|Use your recovery code/u, `everyone DataConnect keeps a password for is ${state}`);
			await setState("person_lee_ways", false, false);
			await setState(mayaSubject, false, false);
		}
	}));
});

peopleTest("a-replacement-is-not-written-when-the-proof-runs-out-while-the-write-reads-the-old-password", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await mayaWithAPassword(world);
	const person = await readPerson(world, "Maya");
	const active = await readOidcConfig("active");
	assert.ok(active);
	const revision = await readPersonVerifierRevision(person.subjectId);
	assert.ok(revision);
	await sqlOn("INSERT INTO tokens(token_id, subject_id, client_id, token_kind, revoked, created_at) VALUES (?, ?, 'test', 'owner', ?, ?)", ["token_maya_late", person.subjectId, isPostgresStorageBackend() ? false : 0, new Date().toISOString()]);
	const proof = {
		revision: active.revision, identity: { issuer: world.fixture.issuer, subject: "household-maya", email: null, name: null, contact: null },
		sessionHash: sessionHash(maya),
	};
	const replace = async (fence: ReturnType<typeof providerPasswordFence>) => createOwnerPasswordVerifierStore().writeAndRevokeAccess(
		await createOwnerPasswordVerifier(NEW_PASSWORD), person.subjectId, null, revision, false, undefined, fence,
	);
	// The server's clock alone is moved, and only while the write reads the password it replaces: no sign-in traffic.
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	try {
		const fence = providerPasswordFence(person, { ...proof, deadline: Date.now() + 60_000 });
		const lateRead = {
			...fence,
			async check(tx: Parameters<typeof fence.check>[0]) {
				const answer = await fence.check(tx);
				const query = tx.query;
				(tx as { query: typeof query }).query = (async (sql: string, params?: readonly unknown[]) => {
					const rows = await query(sql, params);
					if (/SELECT verifier_json FROM people/u.test(sql)) mock.timers.tick(61_000);
					return rows;
				}) as typeof query;
				return answer;
			},
		};
		await assert.rejects(replace(lateRead), refusal("expired"));
	} finally {
		mock.timers.reset();
	}
	assert.equal(await readPersonVerifierRevision(person.subjectId), revision, "her password is unchanged");
	assert.equal(await sessionIsLive(maya), true, "nobody was signed out");
	assert.equal(await ownerTokenRevoked("token_maya_late"), false, "no token ended");
	// Inside the proof, the same write goes through.
	assert.equal(await replace(providerPasswordFence(person, { ...proof, deadline: Date.now() + 60_000 })), true);
	assert.notEqual(await readPersonVerifierRevision(person.subjectId), revision);
})));

peopleTest("a-password-changed-while-the-provider-is-asked-is-not-replaced", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await mayaWithAPassword(world);
	const attempt = await world.authorize(await addPassword(world, maya, { newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }), "maya");
	// Meanwhile she remembers it and changes it the usual way.
	const remembered = "the password she remembered and changed";
	const change = await world.post("/owner/password/change", { currentPassword: FIRST_PASSWORD, newPassword: remembered }, maya);
	assert.equal(change.status, 204, await change.clone().text());
	const refused = await fetch(new URL(attempt.callback, world.origin), {
		headers: { Cookie: `${maya}; ${attempt.browser}`, Accept: "text/html" }, redirect: "manual",
	});
	assert.equal(refused.status, 303);
	assert.equal(refused.headers.get("Location"), "/settings/sign-in?password=owner_password_changed");
	assert.ok(await signInAs(world.origin, "maya", remembered), "the password she changed is kept");
	assert.equal(await passwordSignsIn(world, "maya", NEW_PASSWORD), false);
})));

/**
 * A person who joined through the provider, signed in on two devices, with an owner token, and the write a first
 * password makes once the provider has confirmed her. `write` is what the route's callback calls; each test changes
 * the world after the route's own checks and before this write, then calls it.
 */
async function firstPasswordWrite(world: World) {
	const maya = await joinThroughProvider(world, "Maya", "maya");
	const otherDevice = cookieOf(await world.providerSignIn("maya"), SESSION_COOKIE);
	assert.ok(otherDevice);
	const person = await readPerson(world, "Maya");
	const active = await readOidcConfig("active");
	assert.ok(active);
	const tokenId = `token_${person.personId}`;
	await sqlOn("INSERT INTO tokens(token_id, subject_id, client_id, token_kind, revoked, created_at) VALUES (?, ?, 'test', 'owner', ?, ?)", [tokenId, person.subjectId, isPostgresStorageBackend() ? false : 0, new Date().toISOString()]);
	const proof = {
		revision: active.revision, identity: { issuer: world.fixture.issuer, subject: "household-maya", email: null, name: null, contact: null },
		sessionHash: sessionHash(maya),
	};
	return {
		maya, otherDevice, person, proof,
		write: async (fence = providerPasswordFence(person, { ...proof, deadline: Date.now() + 60_000 })) =>
			createOwnerPasswordVerifierStore().writeAndRevokeAccess(
				await createOwnerPasswordVerifier(FIRST_PASSWORD), person.subjectId, proof.sessionHash, undefined, true, "maya", fence,
			),
		async assertNothingWritten(why: string) {
			const after = await readPerson(world, "Maya");
			assert.equal(after.hasVerifier, false, `${why}: no password`);
			assert.equal(after.signInName, null, `${why}: no sign-in name`);
			assert.equal(await sessionRevoked(otherDevice), false, `${why}: her other device stays signed in`);
			assert.equal(await ownerTokenRevoked(tokenId), false, `${why}: her owner token is not revoked`);
		},
	};
}

async function sqlOn(text: string, params: unknown[]): Promise<void> {
	let n = 0;
	if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
	else getDb().prepare(text).run(...params);
}

async function sessionRevoked(cookie: string): Promise<boolean> {
	const query = "SELECT revoked_at FROM owner_sessions WHERE id_hash = ";
	if (isPostgresStorageBackend()) return (await postgresQuery<{ revoked_at: number | null }>(`${query}$1`, [sessionHash(cookie)])).rows[0]?.revoked_at != null;
	return getDb().prepare(`${query}?`).get<{ revoked_at: number | null }>(sessionHash(cookie))?.revoked_at != null;
}

async function ownerTokenRevoked(tokenId: string): Promise<boolean> {
	if (isPostgresStorageBackend()) return (await postgresQuery<{ revoked: boolean }>("SELECT revoked FROM tokens WHERE token_id = $1", [tokenId])).rows[0]?.revoked === true;
	return Number(getDb().prepare("SELECT revoked FROM tokens WHERE token_id = ?").get<{ revoked: number }>(tokenId)?.revoked) === 1;
}

const refusal = (reason: string) => (error: unknown) => error instanceof FirstPasswordFenceError && error.reason === reason;

peopleTest("a-first-password-is-not-written-once-the-providers-proof-has-run-out", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const first = await firstPasswordWrite(world);
	// Already past the deadline on the way in.
	await assert.rejects(first.write(providerPasswordFence(first.person, { ...first.proof, deadline: Date.now() - 1 })), refusal("expired"));
	await first.assertNothingWritten("past the deadline");

	// The proof runs out during a slow lookup inside the write: the last read is slow, the deadline passes, nothing is written.
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	const slow = providerPasswordFence(first.person, { ...first.proof, deadline: Date.now() + 300 });
	const slowed = { ...slow, check: (tx: Parameters<typeof slow.check>[0]) => slow.check({
		...tx,
		query: async (sql: string, params?: readonly unknown[]) => {
			const rows = await tx.query(sql, params);
			if (/FROM people_oidc_identities WHERE issuer = \? AND oidc_subject = \? AND person_id/u.test(sql)) mock.timers.tick(600);
			return rows;
		},
	} as typeof tx) };
	try {
		await assert.rejects(first.write(slowed), refusal("expired"));
	} finally {
		mock.timers.reset();
	}
	await first.assertNothingWritten("the proof ran out mid-write");

	// The sign-in session's own end counts the same, and the same write goes through inside the proof.
	await sqlOn("UPDATE owner_sessions SET expires_at = ? WHERE id_hash = ?", [Math.floor(Date.now() / 1000) - 1, first.proof.sessionHash]);
	await assert.rejects(first.write(), refusal("person_unavailable"));
	await sqlOn("UPDATE owner_sessions SET expires_at = ? WHERE id_hash = ?", [Math.floor(Date.now() / 1000) + 3600, first.proof.sessionHash]);
	assert.equal(await first.write(), true);
	const after = await readPerson(world, "Maya");
	assert.equal(after.hasVerifier, true);
	assert.equal(after.signInName, "maya");
	assert.equal(await sessionIsLive(first.otherDevice), false);
	assert.equal(await sessionIsLive(first.maya), true);
})));

peopleTest("a-first-password-is-not-written-when-the-provider-changed-after-the-check", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const first = await firstPasswordWrite(world);
	// The administrator changes the provider's settings (a new revision) after the route looked.
	await sqlOn("UPDATE people_oidc_config SET revision = ? WHERE slot = 'active'", ["a-newer-revision"]);
	await assert.rejects(first.write(), refusal("stale"));
	await first.assertNothingWritten("the provider's settings changed");
	await sqlOn("UPDATE people_oidc_config SET revision = ? WHERE slot = 'active'", [first.proof.revision]);

	// The provider is turned off.
	await sqlOn("UPDATE people_oidc_config SET slot = 'draft' WHERE slot = 'active'", []);
	await assert.rejects(first.write(), refusal("stale"));
	await first.assertNothingWritten("the provider was turned off");
	await sqlOn("UPDATE people_oidc_config SET slot = 'active' WHERE slot = 'draft'", []);

	// The provider account is no longer hers.
	await sqlOn("UPDATE people_oidc_identities SET oidc_subject = ? WHERE oidc_subject = ?", ["household-maya-moved", "household-maya"]);
	await assert.rejects(first.write(), refusal("not_linked"));
	await first.assertNothingWritten("the provider account was unlinked");
})));

peopleTest("a-first-password-is-not-written-when-the-session-or-person-ended-after-the-check", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const first = await firstPasswordWrite(world);
	// She is paused after the route looked.
	await sqlOn("UPDATE people SET paused_at = ? WHERE subject_id = ?", [Math.floor(Date.now() / 1000), first.person.subjectId]);
	await assert.rejects(first.write(), refusal("person_unavailable"));
	await first.assertNothingWritten("she was paused");
	await sqlOn("UPDATE people SET paused_at = NULL WHERE subject_id = ?", [first.person.subjectId]);

	// The session that asked is signed out after the route looked.
	await getOwnerSessionStore().revokeSession(first.proof.sessionHash, Math.floor(Date.now() / 1000));
	await assert.rejects(first.write(), refusal("person_unavailable"));
	await first.assertNothingWritten("the session was signed out");
})));

peopleTest("adding-a-password-writes-nothing-when-the-session-is-signed-out-before-the-provider-returns", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await joinThroughProvider(world, "Maya", "maya");
	const attempt = await world.authorize(await addPassword(world, maya), "maya");
	// She signs out here (or an administrator signs her out) while she is at the provider.
	await getOwnerSessionStore().revokeSession(sessionHash(maya), Math.floor(Date.now() / 1000));
	const refused = await world.get(attempt.callback, `${maya}; ${attempt.browser}`);
	assert.equal(refused.status, 400, await refused.clone().text());
	assert.deepEqual(await refused.json(), { error: { code: "invalid_provider_attempt" } });
	const person = await readPerson(world, "Maya");
	assert.equal(person.hasVerifier, false);
	assert.equal(person.signInName, null);
})));

peopleTest("adding-a-password-is-refused-when-the-providers-sign-in-is-not-fresh", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await joinThroughProvider(world, "Maya", "maya");
	world.fixture.setFault("stale-auth-time");
	try {
		const attempt = await world.authorize(await addPassword(world, maya), "maya");
		const refused = await world.get(attempt.callback, `${maya}; ${attempt.browser}`);
		assert.equal(refused.status, 400);
		assert.deepEqual(await refused.json(), { error: { code: "provider_verification_failed" } });
	} finally {
		world.fixture.setFault("none");
	}
	const person = await readPerson(world, "Maya");
	assert.equal(person.hasVerifier, false, "an old sign-in is not a confirmation");
	assert.equal(person.signInName, null);
	assert.equal(await sessionIsLive(maya), true);
})));

peopleTest("adding-a-password-is-refused-when-the-provider-confirms-someone-else", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await joinThroughProvider(world, "Maya", "maya");
	// Another provider account nobody here uses, then one that belongs to another person.
	await joinThroughProvider(world, "Alex", "maya-other");
	for (const account of ["maya-other"] as const) {
		const attempt = await world.authorize(await addPassword(world, maya), account);
		const refused = await world.get(attempt.callback, `${maya}; ${attempt.browser}`);
		assert.equal(refused.status, 403);
		assert.deepEqual(await refused.json(), { error: { code: "provider_wrong_account" } });
	}
	const person = await readPerson(world, "Maya");
	assert.equal(person.hasVerifier, false, "the other account's sign-in sets nothing");
	assert.equal(person.signInName, null);
	assert.equal(await world.people.findBySignInName("maya"), null);
	assert.equal((await readPerson(world, "Alex")).hasVerifier, false, "nor does it give the other person a password");

	// A person the provider does not know at all is refused the same way.
	const unknown = await world.authorize(await addPassword(world, maya), "sam");
	assert.equal((await world.get(unknown.callback, `${maya}; ${unknown.browser}`)).status, 403, "the admin's provider account is not Maya's");
	assert.equal((await readPerson(world, "Maya")).hasVerifier, false);

	// The right account still works afterwards: a refusal spent that request, not her ability to ask again.
	const right = await world.authorize(await addPassword(world, maya), "maya");
	assert.equal((await world.get(right.callback, `${maya}; ${right.browser}`)).status, 200);
	assert.equal((await readPerson(world, "Maya")).hasVerifier, true);
})));

peopleTest("an-add-password-request-works-once-and-a-replay-changes-nothing", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await joinThroughProvider(world, "Maya", "maya");
	const attempt = await world.authorize(await addPassword(world, maya), "maya");

	// Another browser, with no session of hers, cannot finish it; that does not spend it.
	assert.equal((await world.get(attempt.callback, attempt.browser)).status, 400, "no session, no password");
	assert.equal((await readPerson(world, "Maya")).hasVerifier, false);
	assert.equal((await world.get(attempt.callback, `${maya}; ${attempt.browser}`)).status, 400, "the failed try spent the request");

	const second = await world.authorize(await addPassword(world, maya), "maya");
	assert.equal((await world.get(second.callback, `${maya}; ${second.browser}`)).status, 200);
	for (const replay of [second, attempt]) {
		const again = await world.get(replay.callback, `${maya}; ${replay.browser}`);
		assert.equal(again.status, 400, "a spent state is refused");
		assert.deepEqual(await again.json(), { error: { code: "invalid_provider_attempt" } });
	}
	assert.ok(await signInAs(world.origin, "maya", FIRST_PASSWORD), "the first password is the one that was set");

	// Once she has a password, another request replaces it (she forgot it), and the provider is asked again for a sign-in made now.
	const another = await addPassword(world, maya, { newPassword: "a different password, set later", confirmPassword: "a different password, set later" });
	assert.equal(another.status, 303, await another.clone().text());
	assert.equal(new URL(locationOf(another)).searchParams.get("max_age"), "0");
	assert.ok(await signInAs(world.origin, "maya", FIRST_PASSWORD), "nothing changes before the provider answers");
})));

peopleTest("an-add-password-request-is-short-lived", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await joinThroughProvider(world, "Maya", "maya");
	const alex = await joinThroughProvider(world, "Alex", "maya-other");
	// The clock stands still while both requests are made, so each request's proof is made at exactly `asked`, however
	// long the requests take on a slow machine, and the five minutes are measured from that instant to the second.
	const asked = Date.now();
	mock.timers.enable({ apis: ["Date"], now: asked });
	try {
		const inTime = await world.authorize(await addPassword(world, maya), "maya");
		const late = await world.authorize(await addPassword(world, alex, { signInName: "alex" }), "maya-other");
		assert.equal(Date.now(), asked, "both proofs were made at the same instant");
		mock.timers.setTime(asked + 299 * 1000);
		assert.equal((await world.get(inTime.callback, `${maya}; ${inTime.browser}`)).status, 200, "a return inside five minutes is accepted");
		mock.timers.setTime(asked + 301 * 1000);
		const tooLate = await world.get(late.callback, `${alex}; ${late.browser}`);
		assert.equal(tooLate.status, 400, "a return after five minutes is refused");
		assert.deepEqual(await tooLate.json(), { error: { code: "invalid_provider_attempt" } });
		assert.equal((await world.get(late.callback, `${alex}; ${late.browser}`)).status, 400, "and stays spent");
	} finally {
		mock.timers.reset();
	}
	assert.equal((await readPerson(world, "Maya")).hasVerifier, true);
	assert.equal((await readPerson(world, "Alex")).hasVerifier, false, "a late return writes nothing");
})));

peopleTest("adding-a-password-refuses-what-it-cannot-do-before-asking-the-provider", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await joinThroughProvider(world, "Maya", "maya");
	const refuse = async (session: string | undefined, body: Record<string, unknown>, status: number, code: string) => {
		const response = await addPassword(world, session, body);
		assert.equal(response.status, status, await response.clone().text());
		assert.deepEqual(await response.json(), { error: { code } });
		assert.equal(cookieOf(response, BROWSER_COOKIE), undefined, "the provider was not asked");
	};
	await refuse(undefined, {}, 401, "provider_session_required");
	await refuse(maya, { newPassword: "too short", confirmPassword: "too short" }, 400, "owner_password_too_short");
	await refuse(maya, { newPassword: "passwordpassword", confirmPassword: "passwordpassword" }, 400, "owner_password_too_common");
	await refuse(maya, { confirmPassword: "a different one entirely, typed twice" }, 400, "owner_password_mismatch");
	await refuse(maya, { signInName: "" }, 400, "sign_in_name_invalid");
	await refuse(maya, { signInName: "no spaces allowed" }, 400, "sign_in_name_invalid");
	await refuse(maya, { signInName: "sam" }, 409, "sign_in_name_taken");

	// The install's first admin keeps the environment password; a person whose password DataConnect keeps may replace it,
	// but only through a provider account linked to her.
	await refuse(world.admin, {}, 409, "provider_password_unavailable");
	const created = await world.people.createPerson({
		isAdmin: false, name: "Jo", signInName: "jo", subjectId: "person_jo_has_password", verifier: await createOwnerPasswordVerifier(FIRST_PASSWORD),
	});
	assert.ok(created);
	await refuse(await signInAs(world.origin, "jo", FIRST_PASSWORD), {}, 409, "provider_not_linked");
	const person = await readPerson(world, "Maya");
	assert.equal(person.hasVerifier, false);
	assert.equal(person.signInName, null);
})));

peopleTest("a-sign-in-name-taken-while-the-provider-is-asked-leaves-no-password-and-provider-sign-in-working", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const maya = await joinThroughProvider(world, "Maya", "maya");
	const attempt = await world.authorize(await addPassword(world, maya), "maya");
	// Someone takes the name while she is at the provider.
	await world.people.createPerson({
		isAdmin: false, name: "Mayall", signInName: "maya", subjectId: "person_mayall_takes_it", verifier: await createOwnerPasswordVerifier("another password entirely"),
	});
	const refused = await fetch(new URL(attempt.callback, world.origin), {
		headers: { Cookie: `${maya}; ${attempt.browser}`, Accept: "text/html" }, redirect: "manual",
	});
	assert.equal(refused.status, 303);
	assert.equal(refused.headers.get("Location"), "/settings/sign-in?password=sign_in_name_taken");
	const person = await readPerson(world, "Maya");
	assert.equal(person.hasVerifier, false, "the name was taken, so the password was not written either");
	assert.equal(person.signInName, null);
	assert.equal(await sessionIsLive(maya), true, "her session is untouched");
	assert.equal((await world.providerSignIn("maya")).status, 303, "she still signs in through the provider");

	// With a free name it goes through, as both at once.
	const again = await world.authorize(await addPassword(world, maya, { signInName: "maya.k" }), "maya");
	const done = await fetch(new URL(again.callback, world.origin), {
		headers: { Cookie: `${maya}; ${again.browser}`, Accept: "text/html" }, redirect: "manual",
	});
	assert.equal(done.headers.get("Location"), "/settings/sign-in?password=added");
	assert.ok(await signInAs(world.origin, "maya.k", FIRST_PASSWORD));
})));

peopleTest("turning-the-provider-off-counts-a-person-the-password-page-cannot-find", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people, admin } = world;
	const sql = async (text: string, params: unknown[]) => {
		let n = 0;
		if (isPostgresStorageBackend()) await postgresQuery(text.replace(/\?/gu, () => `$${++n}`), params);
		else getDb().prepare(text).run(...params);
	};
	// Ana has a password but no sign-in name, and the install has several people, so the password page cannot find her.
	const ana = await people.createPerson({
		isAdmin: false, name: "Ana", signInName: null, subjectId: "person_ana_no_name", verifier: await createOwnerPasswordVerifier(FIRST_PASSWORD),
	});
	await sql("INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)", [fixture.issuer, "household-maya", ana.personId, fixture.clientId]);
	assert.ok((await people.count()) > 1);
	const signIn = (signInName: string) => fetch(new URL("/owner/login", world.origin), {
		method: "POST", body: JSON.stringify({ signInName, password: FIRST_PASSWORD }),
		headers: { Accept: "application/json", "Content-Type": "application/json" }, redirect: "manual",
	});
	assert.equal((await signIn("")).status, 401, "with several people the password page asks who is signing in");
	// People does not offer a password nobody can sign in with: only the service is her way in.
	assert.equal(await rosterWords(world, ana.personId), "Signs in with Household");
	const config = async () => (await (await world.get("/owner/provider/config", admin)).json()) as {
		active: { revision: string } | null; providerOnlyPeople: string[];
	};
	const before = await config();
	assert.ok(before.active);
	assert.deepEqual(before.providerOnlyPeople, ["Ana"], "a password nobody can reach with is no way in");
	const refused = await world.post("/owner/provider/disable", { revision: before.active.revision, currentPassword: OWNER_PASSWORD }, admin);
	assert.equal(refused.status, 409);
	assert.deepEqual(await refused.json(), { error: { code: "provider_only_people" } });

	// Once the page can find her, she is not left out, and the same rule lets her in.
	assert.equal(await people.setSignInName(ana.subjectId, "ana"), true);
	assert.deepEqual((await config()).providerOnlyPeople, []);
	assert.equal((await signIn("ana")).status, 302);
	assert.equal(await rosterWords(world, ana.personId), "Signs in with a password or Household");
	assert.equal((await world.post("/owner/provider/disable", { revision: before.active.revision, currentPassword: OWNER_PASSWORD }, admin)).status, 204);
})));

peopleTest("an-admin-who-only-signs-in-with-the-provider-gets-back-in-from-the-server-while-it-is-down", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { people } = world;
	// The admin joined through the provider and never set a password.
	const jo = await people.createPerson({ isAdmin: true, name: "Jo", signInName: "jo", subjectId: "person_jo_provider_only", verifier: null });
	assert.equal(jo.hasVerifier, false);
	const passwordStore = createOwnerPasswordVerifierStore();
	const signIn = (password: string) => fetch(new URL("/owner/login", world.origin), {
		method: "POST", body: JSON.stringify({ signInName: "jo", password }),
		headers: { Accept: "application/json", "Content-Type": "application/json" }, redirect: "manual",
	});
	assert.equal((await signIn("jo has no password yet")).status, 401);

	// The provider is down: its settings cannot even be read. The reset touches neither the provider nor the network.
	const rename = async (from: string, to: string) => {
		const sql = `ALTER TABLE ${from} RENAME TO ${to}`;
		if (isPostgresStorageBackend()) await postgresQuery(sql, []);
		else getDb().prepare(sql).run();
	};
	await world.fixture.close();
	await rename("people_oidc_config", "people_oidc_config_away");
	try {
		// A person who is not an admin is still refused, and so is a name nobody has.
		await people.createPerson({ isAdmin: false, name: "Kit", signInName: "kit", subjectId: "person_kit_provider_only", verifier: null });
		await assert.rejects(
			resetAdminPassword({ installOwnerSubjectId: ownerSubject, newPassword: "a password for kit, refused", passwordStore, people, signInName: "kit" }),
			(error: unknown) => error instanceof AdminResetRefusedError && error.reason === "not_admin",
		);
		await resetAdminPassword({
			installOwnerSubjectId: ownerSubject, newPassword: "jo's first password, set on the server", passwordStore, people, signInName: "jo",
		});
		assert.equal((await signIn("jo's first password, set on the server")).status, 302, "the admin signs in with the new password");
		assert.equal((await signIn("jo has no password yet")).status, 401);
		assert.equal((await people.findBySignInName("kit"))?.hasVerifier, false, "nobody else was given a password");
	} finally {
		await rename("people_oidc_config_away", "people_oidc_config");
	}
})));

peopleTest("the-server-reset-command-can-be-run-from-the-pdpp-command-line", async () => {
	const written: string[] = [];
	const sink = (chunk: unknown) => { written.push(String(chunk)); return true; };
	const stderr = { write: sink } as unknown as NodeJS.WriteStream;
	const stdout = { write: sink } as unknown as NodeJS.WriteStream;
	const tty = process.stdin.isTTY;
	// Here there is no terminal and no durable database named, so the command refuses to go on;
	// the point is that the command exists and is the one that answers.
	const code = await pdppCli(["reset-owner-password", "sam"], { stderr, stdout });
	assert.equal(code, 1);
	assert.match(written.join(""), /PDPP_DB_PATH|interactive terminal|PDPP_OWNER_PASSWORD/u);
	assert.doesNotMatch(written.join(""), /Unknown command group/u);
	assert.equal(process.stdin.isTTY, tty);
	assert.match(await helpText(), /reset-owner-password/u);
});

async function helpText(): Promise<string> {
	const written: string[] = [];
	const stdout = { write: (chunk: unknown) => { written.push(String(chunk)); return true; } } as unknown as NodeJS.WriteStream;
	await pdppCli(["--help"], { stderr: stdout, stdout });
	return written.join("");
}

registerCompletenessCheck("people-provider-contract.test.ts");
