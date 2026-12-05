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
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { startHouseholdProviderFixture } from "../../e2e/household-provider-fixture.mjs";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { buildAsApp } from "../server/index.ts";
import { OWNER_CSRF_COOKIE_NAME } from "../server/owner-csrf.ts";
import { startOidc } from "../server/people-oidc.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { closePostgresStorage, initPostgresStorage, isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createOwnerPasswordVerifierStore } from "../server/stores/owner-password-verifier-store.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import { isOidcIdentityLinked, linkOidcIdentity, readOidcConfig } from "../server/stores/people-oidc-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { peopleTest, registerCompletenessCheck } from "./helpers/people/known-red.ts";
import { OWNER_PASSWORD, signInAs } from "./helpers/people/world.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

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

async function withProviderWorld(run: (world: World) => Promise<void>): Promise<void> {
	const people = createPeopleStore();
	await people.adoptInstallOwner(ownerSubject);
	const port = await loopbackPort();
	const origin = `http://127.0.0.1:${port}`;
	const app = buildAsApp({
		asPublicUrl: origin, ownerAuthPassword: OWNER_PASSWORD, ownerAuthSubjectId: ownerSubject,
		ownerPasswordVerifierStore: createOwnerPasswordVerifierStore(),
		...TEST_INTROSPECTION_SERVER_OPTS,
	});
	const ca = getCACertificates("default");
	const fixture = await startHouseholdProviderFixture({ callbackUrl: `${origin}/owner/provider/callback` });
	try {
		setDefaultCACertificates([...ca, await readFile(fixture.certificatePath, "utf8")]);
		await app.listen(port, "127.0.0.1");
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
		assert.equal((await post("/owner/people/first-invite", { signInName: "sam" }, admin)).status, 200);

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
		await Promise.all([app.fastify.close(), fixture.close()]);
	}
}

/** One body on SQLite, or on the runner's PostgreSQL when it names one. */
async function onConfiguredStorage(run: () => Promise<void>): Promise<void> {
	const directory = await mkdtemp(join(tmpdir(), "pdpp-provider-contract-"));
	const previous = { required: process.env.PDPP_OWNER_AUTH_REQUIRED, dataDir: process.env.PDPP_DATA_DIR };
	process.env.PDPP_OWNER_AUTH_REQUIRED = "1";
	process.env.PDPP_DATA_DIR = directory;
	try {
		await initDb(configuredPostgresTestUrl ? ":memory:" : join(directory, "pdpp.sqlite"));
		if (configuredPostgresTestUrl) {
			const databaseName = `pdpp_test_people_${randomBytes(4).toString("hex")}_1`;
			await withTemporaryPostgresDatabase({ connectionString: configuredPostgresTestUrl, databaseName }, async (databaseUrl) => {
				await initPostgresStorage({ backend: "postgres", databaseUrl });
				try {
					await run();
				} finally {
					await closePostgresStorage();
				}
			});
		} else {
			await run();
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
				assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya", email: null }), false, `${label} links no identity`);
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
	assert.equal(await isOidcIdentityLinked({ issuer, subject: "household-maya-other", email: null }), true);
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
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya", email: null }), false);

	// A browser with no session cannot finish a link another browser started.
	const orphaned = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, maya), "maya");
	assert.equal((await world.get(orphaned.callback, orphaned.browser)).status, 400, "another browser, with no session, cannot finish a link");
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya", email: null }), false);

	// A recent password starts the link; the account the provider returns is bound to this person.
	const attempt = await world.authorize(await world.post("/owner/provider/link", { currentPassword: password }, maya), "maya");
	assert.equal(new URL(attempt.start.headers.get("Location")!).searchParams.get("prompt"), "select_account",
		"the provider is asked which account, not left to choose silently");
	const linked = await world.get(attempt.callback, `${maya}; ${attempt.browser}`);
	assert.equal(linked.status, 200, await linked.clone().text());
	assert.deepEqual(await linked.json(), { linked: true });
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya", email: null }), true);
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
	assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya-other", email: null }), true);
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
		isOidcIdentityLinked({ issuer: fixture.issuer, subject, email: null })));
	assert.ok(linked.filter(Boolean).length <= 1, "at most the winner's provider account is linked");
	assert.equal((await world.post("/owner/invite/preview", { token })).status, 404, "the invite is spent");
})));

peopleTest("sign-in-page-leads-with-the-provider-and-keeps-the-password-one-step-away", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const page = async (path: string, cookies = "") => (await world.get(path, cookies)).text();
	const returnTo = "/settings/sign-in";
	const first = await page(`/owner/login?return_to=${encodeURIComponent(returnTo)}`);
	assert.match(first, /Continue with Household/u);
	assert.match(first, />Not you\?<\/button>/u);
	assert.doesNotMatch(first, /name="password"/u, "the password form waits until it is asked for");
	const link = /<a href="([^"]+)">Use a password instead<\/a>/u.exec(first)?.[1]?.replaceAll("&amp;", "&");
	assert.ok(link, "a plain link opens the password form");
	assert.equal(new URL(link, world.origin).searchParams.get("return_to"), returnTo, "the link keeps where the person was going");
	assert.match(first, /Help signing in/u);

	const withPassword = await page(link);
	assert.match(withPassword, /Continue with Household/u, "the provider stays one press away");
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

peopleTest("provider-attempt-ends-at-its-deadline", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
	const { fixture, people } = world;
	const password = "a password for the deadline test";
	await people.createPerson({
		isAdmin: false, name: "Maya", signInName: "maya", subjectId: "person_maya_deadline",
		verifier: await createOwnerPasswordVerifier(password),
	});
	const maya = await signInAs(world.origin, "maya", password);
	const linkedMaya = () => isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-maya", email: null });

	// A callback admitted just before the cutoff, whose exchange finishes after it, links nothing.
	const start = await world.post("/owner/provider/link", { currentPassword: password }, maya);
	mock.timers.enable({ apis: ["Date"], now: Date.now() });
	mock.timers.tick(599 * 1000);
	const attempt = await world.authorize(start, "maya");
	const release = fixture.holdTokens();
	const slow = world.get(attempt.callback, `${maya}; ${attempt.browser}`);
	await new Promise((resolve) => setTimeout(resolve, 300));
	mock.timers.tick(5 * 1000);
	release();
	const late = await slow;
	assert.equal(late.status, 400, "a link whose exchange ran past the attempt's end is refused");
	// The exchange is cut off at the deadline (verification fails) or its result is dropped (attempt over).
	const lateCode = ((await late.json()) as { error: { code: string } }).error.code;
	assert.ok(["provider_verification_failed", "invalid_provider_attempt"].includes(lateCode), lateCode);
	assert.equal(await linkedMaya(), false);
	mock.timers.reset();

	// The write itself refuses past the deadline, even if every earlier check passed.
	const active = await readOidcConfig("active");
	assert.ok(active);
	const identity = { issuer: fixture.issuer, subject: "household-maya", email: null };
	const input = { revision: active.revision, identity, subjectId: "person_maya_deadline", sessionHash: sessionHash(maya) };
	assert.equal(await linkOidcIdentity(people, { ...input, deadline: Date.now() - 1 }), "expired");
	assert.equal(await linkedMaya(), false);
	assert.equal(await linkOidcIdentity(people, { ...input, deadline: Date.now() + 60_000 }), "linked", "the same write passes inside the deadline");

	// A provider that never answers cannot hold the exchange past the deadline.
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

peopleTest("password-sign-in-works-while-the-provider-lookup-fails", () => onConfiguredStorage(() => withProviderWorld(async (world) => {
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
	const fetchedBy = async (signIn: () => Promise<Response>) => {
		const before = fixture.jwksRequests();
		const response = await signIn();
		return { response, fetched: fixture.jwksRequests() - before };
	};
	const ordinary = await fetchedBy(() => world.providerSignIn("sam"));
	assert.equal(ordinary.response.status, 303);
	assert.equal(ordinary.fetched, 1, "a sign-in reads the provider's keys once");

	// The provider rotates to a new key id; the next sign-in picks it up, still with one fetch.
	fixture.rotateKey();
	const rotated = await fetchedBy(() => world.providerSignIn("sam"));
	assert.equal(rotated.response.status, 303, "a new key id signs people in without a restart");
	assert.equal(rotated.fetched, 1);

	// A key id the provider never published is refused, and does not make the server fetch keys in a loop.
	fixture.setFault("unknown-kid");
	const unknown = await fetchedBy(() => world.providerSignIn("sam"));
	assert.equal(unknown.response.status, 400);
	assert.deepEqual(await unknown.response.json(), { error: { code: "provider_verification_failed" } });
	assert.ok(unknown.fetched <= 1, `an unknown key id costs at most one key fetch (${unknown.fetched})`);
	fixture.setFault("none");
})));

registerCompletenessCheck("people-provider-contract.test.ts");
