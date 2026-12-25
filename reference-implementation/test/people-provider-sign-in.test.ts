// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { mock } from "node:test";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { startHouseholdProviderFixture } from "../../e2e/household-provider-fixture.mjs";
import { closeDb, initDb } from "../server/db.ts";
import { buildAsApp, startServer } from "../server/index.ts";
import { OWNER_CSRF_COOKIE_NAME } from "../server/owner-csrf.ts";
import { forgetProviderKeys } from "../server/people-oidc.ts";
import { purgeExpiredPeople } from "../server/people-purge.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import { parseReachabilityContract } from "../server/reachability-contract.ts";
import { getOwnerSessionStore } from "../server/stores/owner-session-store.ts";
import { enableOidc, hasActiveOidcLink, isOidcIdentityLinked, readOidcConfig, recordOidcTest, saveOidcDraft } from "../server/stores/people-oidc-store.ts";
import { changePersonAccess, createPeopleStore, PERSON_REMOVAL_RETENTION_SECONDS, previewPeopleInvite, setPersonAdmin, sqlAll } from "../server/stores/people-store.ts";
import { closeTestServer, type TestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { whileFenceCommit, whileFenceIsBlocked } from "./helpers/people/fence-faults.ts";
import { peopleTest, registerCompletenessCheck } from "./helpers/people/known-red.ts";
import { OWNER_PASSWORD, signInAs } from "./helpers/people/world.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const ownerSubject = "provider-test-admin";

async function close(server: ReturnType<typeof createServer>) {
	await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function loopbackPort() {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const address = probe.address();
	assert.ok(address && typeof address === "object");
	await close(probe);
	return address.port;
}

function cookie(response: Response, name: string): string {
	const value = response.headers.getSetCookie().find((item) => item.startsWith(`${name}=`));
	assert.ok(value, `expected ${name} cookie on ${response.status}`);
	return value.split(";")[0]!;
}

function sessionHash(sessionCookie: string): string {
	return createHash("sha256").update(sessionCookie.slice(sessionCookie.indexOf("=") + 1)).digest("base64url");
}

async function body<T>(response: Response): Promise<T> {
	return await response.json() as T;
}

function location(response: Response): string {
	const url = response.headers.get("Location");
	assert.ok(url, `expected a redirect, got ${response.status}`);
	return url;
}

async function verifyBundledConsoleProviderOrigin() {
	const configured = "https://vault.example";
	const reachabilityContract = parseReachabilityContract({
		env: {},
		bindHost: "127.0.0.1",
		referenceOrigin: configured,
		trustedHosts: "other.example",
	});
	const app = buildAsApp({
		asPublicUrl: configured,
		reachabilityContract,
		ownerAuthPassword: OWNER_PASSWORD,
		ownerAuthSubjectId: ownerSubject,
		...TEST_INTROSPECTION_SERVER_OPTS,
	});
	try {
		const provider = (host: string) => app.fastify.inject({
			method: "GET",
			url: "/owner/provider",
			remoteAddress: "127.0.0.1",
			headers: { host: "127.0.0.1", "x-forwarded-host": host, "x-forwarded-proto": "https" },
		});
		const canonical = await provider("vault.example");
		assert.equal(canonical.statusCode, 200);
		// With no active provider the answer still hands the invite page the CSRF token it posts with.
		const answer = canonical.json();
		assert.equal(answer.provider, null);
		assert.equal(typeof answer.csrfToken, "string");
		assert.deepEqual(Object.keys(answer).sort(), ["csrfToken", "provider"]);
		const otherAddress = await provider("other.example");
		assert.equal(otherAddress.statusCode, 400);
		assert.deepEqual(otherAddress.json().error, {
			code: "provider_origin_mismatch",
			configured_origin: configured,
		});
	} finally {
		await app.fastify.close();
	}
}

async function providerJourney(dbPath: string, databaseUrl?: string) {
	const people = createPeopleStore();
	await people.adoptInstallOwner(ownerSubject);
	await verifyBundledConsoleProviderOrigin();
	const port = await loopbackPort();
	const origin = `http://127.0.0.1:${port}`;
	const app = buildAsApp({ asPublicUrl: origin, ownerAuthPassword: OWNER_PASSWORD, ownerAuthSubjectId: ownerSubject, ...TEST_INTROSPECTION_SERVER_OPTS });
	const ca = getCACertificates("default");
	// The server keeps a provider's keys by its address. This provider is new, even on an address an earlier one had.
	forgetProviderKeys();
	const fixture = await startHouseholdProviderFixture({ callbackUrl: `${origin}/owner/provider/callback` });
	let restarted: TestServer | undefined;
	try {
		setDefaultCACertificates([...ca, await readFile(fixture.certificatePath, "utf8")]);
		await app.listen(port, "127.0.0.1");
		const admin = await signInAs(origin, "", OWNER_PASSWORD);
		const secondAdminSession = await signInAs(origin, "", OWNER_PASSWORD);
		const get = (path: string, cookies = "") =>
			fetch(new URL(path, origin), { headers: { Cookie: cookies }, redirect: "manual" });
		const post = (path: string, body: Record<string, unknown>, cookies = "") =>
			fetch(new URL(path, origin), {
				method: "POST", body: JSON.stringify(body),
				headers: { "Content-Type": "application/json", Cookie: cookies }, redirect: "manual",
			});
		const configure = async () => {
			const response = await post("/owner/provider/config", {
				issuer: fixture.issuer, clientId: fixture.clientId, label: "Household",
			}, admin);
			assert.equal(response.status, 201, "the signed-in admin can save the disabled provider");
			return (await body<{ revision: string }>(response)).revision;
		};
		async function authorize(start: Response, person: string, wrongNonce = false) {
			assert.equal(start.status, 303, await start.text());
			const authorization = new URL(location(start));
			if (wrongNonce) authorization.searchParams.set("nonce", "different-nonce");
			const choice = await (await fetch(authorization)).text();
			const attempt = /name="attempt" value="([^"]+)"/u.exec(choice)?.[1];
			assert.ok(attempt);
			const selected = await fetch(new URL("/authorize", fixture.issuer), {
				method: "POST", body: new URLSearchParams({ attempt, person }), redirect: "manual",
			});
			assert.equal(selected.status, 303);
			return {
				callback: location(selected),
				browser: cookie(start, "pdpp_people_oidc"),
			};
		}

		const noProviderLoginHtml = await (await get("/owner/login")).text();
		assert.equal(noProviderLoginHtml.includes("Not you?"), false);
		const firstRevision = await configure();
		assert.equal((await post("/owner/provider/test", { revision: firstRevision }, admin)).status, 401,
			"an admin session alone cannot start a provider link");
		assert.equal((await post("/owner/provider/test", { revision: firstRevision, currentPassword: "wrong" }, admin)).status, 401);
		const stale = await authorize(await post("/owner/provider/test", { revision: firstRevision, currentPassword: OWNER_PASSWORD }, admin), "sam");
		const nextRevision = await configure();
		assert.equal((await get(stale.callback, `${admin}; ${stale.browser}`)).status, 409);
		const badNonce = await authorize(await post("/owner/provider/test", { revision: nextRevision, currentPassword: OWNER_PASSWORD }, admin), "sam", true);
		assert.equal((await get(badNonce.callback, `${admin}; ${badNonce.browser}`)).status, 400, "a signed ID token with the wrong nonce is refused");
		assert.equal(((await (await get("/owner/provider")).json()) as { provider: unknown }).provider, null);
		assert.equal(await people.count(), 1);

		const revision = (await body<{ draft: { revision: string } }>(await get("/owner/provider/config", admin))).draft.revision;
		assert.equal((await post("/owner/provider/enable", { revision }, admin)).status, 409);
		if (databaseUrl) {
			// The fence giving up answers 503 with Retry-After: busy when it never reached COMMIT, unknown when the
			// COMMIT was sent and its answer never came (the page shows its own "try again" words for both).
			const code = async (response: Response) => {
				assert.equal(response.status, 503);
				assert.ok(Number(response.headers.get("retry-after")) > 0);
				return (await body<{ error: { code: string } }>(response)).error.code;
			};
			assert.equal(await code(await whileFenceIsBlocked(databaseUrl, () => post("/owner/provider/enable", { revision }, admin))), "people_busy");
			assert.equal(
				await code(await whileFenceCommit("reset before it arrives", () => post("/owner/provider/enable", { revision }, admin))),
				"people_outcome_unknown",
			);
			assert.equal((await post("/owner/provider/enable", { revision }, admin)).status, 409);
		}
		const browserConfig = await get("/owner/provider/config", admin);
		const { csrfToken: setupCsrfToken, canConfirmWithProvider } = await body<{
			csrfToken?: string;
			canConfirmWithProvider: boolean;
		}>(browserConfig);
		assert.equal(canConfirmWithProvider, false, "the unconfigured provider is not an existing sign-in method");
		assert.ok(setupCsrfToken, "settings supplies the existing CSRF token for a browser form");
		const csrfCookie = cookie(browserConfig, OWNER_CSRF_COOKIE_NAME);
		assert.equal(browserConfig.headers.get("Cache-Control"), "no-store");
		const browserTest = (password: string, testRevision: string) => fetch(new URL("/owner/provider/test", origin), {
			method: "POST",
			headers: { Accept: "text/html", Cookie: `${admin}; ${csrfCookie}` },
			body: new URLSearchParams({ _csrf: setupCsrfToken, revision: testRevision, currentPassword: password }),
			redirect: "manual",
		});
		const failedTest = await browserTest("wrong", revision);
		assert.equal(failedTest.status, 303);
		assert.equal(location(failedTest), "/settings/how-people-sign-in?test=provider_existing_proof_required");
		const setup = await authorize(await post("/owner/provider/test", { revision, currentPassword: OWNER_PASSWORD }, admin), "sam");
		assert.equal((await get(setup.callback, admin)).status, 400, "the callback needs the attempt's browser");
		const alias = new URL(setup.callback);
		alias.hostname = "localhost";
		const wrongOrigin = await fetch(alias, {
			headers: { Cookie: `${admin}; ${setup.browser}` }, redirect: "manual",
		});
		assert.equal(wrongOrigin.status, 400, "the callback is refused on another origin");
		const tested = await get(setup.callback, `${admin}; ${setup.browser}`);
		assert.equal(tested.status, 200, await tested.clone().text());
		const result = await body<{ email: string | null; subject: string; revision: string }>(tested);
		assert.equal(result.email, null);
		assert.equal(result.subject, "household-sam");
		assert.equal((await get(setup.callback, `${admin}; ${setup.browser}`)).status, 400);

		const cancelledSetup = await authorize(await browserTest(OWNER_PASSWORD, result.revision), "sam");
		const cancelledReturn = new URL(cancelledSetup.callback);
		cancelledReturn.searchParams.delete("code");
		cancelledReturn.searchParams.set("error", "access_denied");
		const returnedToSettings = await fetch(cancelledReturn, {
			headers: { Accept: "text/html", Cookie: `${admin}; ${cancelledSetup.browser}` },
			redirect: "manual",
		});
		assert.equal(returnedToSettings.status, 303);
		assert.equal(location(returnedToSettings), "/settings/how-people-sign-in?test=provider_cancelled");

		const nextDraft = await body<{ draft: { revision: string; tested: boolean } }>(await get("/owner/provider/config", admin));
		assert.equal(nextDraft.draft.tested, false);
		const browserSetup = await authorize(await browserTest(OWNER_PASSWORD, nextDraft.draft.revision), "sam");
		const browserReturn = await fetch(browserSetup.callback, {
			headers: { Accept: "text/html", Cookie: `${admin}; ${browserSetup.browser}` },
			redirect: "manual",
		});
		assert.equal(browserReturn.status, 303);
		assert.equal(location(browserReturn), "/settings/how-people-sign-in?test=success");
		assert.equal(await browserReturn.text(), "", "the browser is not sent the provider identity");
		const currentDraft = await body<{ draft: { revision: string; tested: boolean } }>(await get("/owner/provider/config", admin));
		const otherDraft = await body<{ draft: { tested: boolean } }>(await get("/owner/provider/config", secondAdminSession));
		assert.equal(currentDraft.draft.tested, true);
		assert.equal(otherDraft.draft.tested, false, "another admin session has not finished its own test");
		assert.equal((await post("/owner/provider/enable", { revision: currentDraft.draft.revision }, secondAdminSession)).status, 409);
		assert.equal((await post("/owner/provider/enable", { revision: currentDraft.draft.revision }, admin)).status, 204);
		assert.equal(await people.count(), 1, "the no-email admin identity links to the existing person");
		const adminMethods = await body<{ active: { revision: string }; draft: null; canConfirmWithProvider: boolean }>(
			await get("/owner/provider/config", admin),
		);
		assert.equal(adminMethods.active.revision, currentDraft.draft.revision, "another tab now reads the active settings");
		assert.equal(adminMethods.draft, null, "the tested draft has moved out of setup");
		// A repeat from the session that enabled it (its answer was lost) finds it on; another session is stale.
		assert.equal((await post("/owner/provider/enable", { revision: currentDraft.draft.revision }, admin)).status, 204);
		const repeatEnable = await post("/owner/provider/enable", { revision: currentDraft.draft.revision }, secondAdminSession);
		assert.equal(repeatEnable.status, 409);
		assert.deepEqual(await repeatEnable.json(), { error: { code: "stale" } });
		assert.equal(adminMethods.canConfirmWithProvider, true, "the currently linked provider can confirm this admin");

		const login = await authorize(await post("/owner/provider/login", {}), "sam");
		const loggedIn = await get(login.callback, login.browser);
		assert.equal(loggedIn.status, 303);
		const adminByProvider = cookie(loggedIn, "pdpp_owner_session");
		assert.equal((await body<{ isAdmin: boolean }>(await get("/owner/sessions", adminByProvider))).isAdmin, true);

		const nameOf = async () => (await people.findBySubject(ownerSubject))?.name;
		assert.equal(await nameOf(), "Sam Rivera", "linking the service named the owner who was still called Admin");
		const roster = await body<{ people: Array<{ name: string; signInContact: string | null; signInMethod: string }> }>(
			await get("/owner/people", adminByProvider));
		assert.deepEqual(roster.people.map(({ name, signInContact, signInMethod }) => ({ name, signInContact, signInMethod })),
			[{ name: "Sam Rivera", signInContact: "sam", signInMethod: "Password and Household" }],
			"People shows the service's username when it gave no email, and the method is the service's own name");
		const signInAgain = async () => {
			const again = await authorize(await post("/owner/provider/login", {}), "sam");
			assert.equal((await get(again.callback, again.browser)).status, 303);
		};
		await sqlAll("UPDATE people SET name = 'Sam Typed', name_source = 'typed' WHERE subject_id = ? RETURNING person_id", [ownerSubject]);
		await signInAgain();
		assert.equal(await nameOf(), "Sam Typed", "a name typed in DataConnect survives a sign-in through the service");
		await sqlAll("UPDATE people SET name = 'Sam Before', name_source = 'provider' WHERE subject_id = ? RETURNING person_id", [ownerSubject]);
		await signInAgain();
		assert.equal(await nameOf(), "Sam Rivera", "a name from the service follows the service on the next sign-in");

		const uninvited = await authorize(await post("/owner/provider/login", {}), "maya");
		const uninvitedJson = await get(uninvited.callback, uninvited.browser);
		assert.equal(uninvitedJson.status, 403);
		assert.deepEqual(await uninvitedJson.json(), { error: { code: "provider_person_unavailable" } });

		const returnTo = "/settings?tab=tools";
		const hostedPage = await get(`/owner/login?return_to=${encodeURIComponent(returnTo)}`);
		const hostedLoginHtml = await hostedPage.text();
		const providerForm = /<form[^>]*action="(\/owner\/provider\/login)"[^>]*>([\s\S]*?)<\/form>/u.exec(hostedLoginHtml);
		assert.ok(providerForm);
		const [, providerAction, providerFields] = providerForm;
		assert.ok(providerAction && providerFields);
		const csrf = /name="_csrf" value="([^"]+)"/u.exec(providerFields)?.[1];
		assert.ok(csrf);
		const providerReturnTo = /name="return_to" value="([^"]+)"/u.exec(providerFields)?.[1];
		assert.equal(providerReturnTo, returnTo);
		const loginCsrfCookie = cookie(hostedPage, OWNER_CSRF_COOKIE_NAME);
		const submitLogin = (path: string, fields: Record<string, string>) => fetch(new URL(path, origin), {
			method: "POST", redirect: "manual",
			headers: { Accept: "text/html", Cookie: loginCsrfCookie },
			body: new URLSearchParams({ _csrf: csrf, return_to: returnTo, ...fields }),
		});
		const finishHostedLogin = (callback: string | URL, browser: string) => fetch(callback, {
			headers: { Accept: "text/html", Cookie: `${loginCsrfCookie}; ${browser}` },
			redirect: "manual",
		});

		const ordinaryStart = await submitLogin(providerAction, { return_to: providerReturnTo });
		assert.equal(new URL(location(ordinaryStart)).searchParams.get("prompt"), null);
		const hostedUninvited = await authorize(ordinaryStart, "maya");
		const refusedLogin = await finishHostedLogin(hostedUninvited.callback, hostedUninvited.browser);
		assert.equal(refusedLogin.status, 403);
		assert.equal(refusedLogin.headers.getSetCookie().some((value) => value.startsWith("pdpp_owner_session=")), false);
		assert.equal(await people.count(), 1, "an uninvited subject never creates a person");

		assert.equal(providerFields.includes("Not you?"), false, "the sign-in page names nobody, so it has no Not you?");
		const chooser = /<button[^>]*type="submit"[^>]*name="([^"]+)" value="([^"]+)"[^>]*>Use a different account<\/button>/u.exec(await refusedLogin.clone().text());
		assert.ok(chooser, 'the page for an account nobody invited offers a native "Use a different account" submit');
		const [, chooserName, chooserValue] = chooser;
		assert.ok(chooserName && chooserValue);
		const chooseAccount = await submitLogin(providerAction, { return_to: providerReturnTo, [chooserName]: chooserValue });
		// The fixture's discovery lists no prompt values, so the provider shows its sign-in form.
		assert.equal(new URL(location(chooseAccount)).searchParams.get("prompt"), "login");
		const selectedAccount = await authorize(chooseAccount, "sam");
		const selectedLogin = await finishHostedLogin(selectedAccount.callback, selectedAccount.browser);
		assert.equal(location(selectedLogin), returnTo);
		assert.ok(cookie(selectedLogin, "pdpp_owner_session"));

		const cancelledLogin = await authorize(await submitLogin("/owner/provider/login", {}), "sam");
		const cancelledLoginReturn = new URL(cancelledLogin.callback);
		cancelledLoginReturn.searchParams.delete("code");
		cancelledLoginReturn.searchParams.set("error", "access_denied");
		const cancelledPage = await finishHostedLogin(cancelledLoginReturn, cancelledLogin.browser);
		assert.equal(cancelledPage.status, 400);
		assert.equal(cancelledPage.headers.getSetCookie().some((value) => value.startsWith("pdpp_owner_session=")), false);

		const wrongPasswordPage = await submitLogin("/owner/login", { password: "not the owner password" });
		assert.equal(wrongPasswordPage.status, 401);
		const [refusedHtml, cancelledHtml, wrongPasswordHtml] = await Promise.all([
			refusedLogin.text(), cancelledPage.text(), wrongPasswordPage.text(),
		]);
		const passwordForm = /action="\/owner\/login"/u;
		const keptReturnTo = /name="return_to" value="\/settings\?tab=tools"/u;
		assert.deepEqual({
			uninvitedAdvice: /Ask an admin for an invite/u.test(refusedHtml),
			uninvitedPasswordForm: passwordForm.test(refusedHtml),
			cancelledAdvice: /sign-in service didn’t finish/iu.test(cancelledHtml),
			cancelledPasswordForm: passwordForm.test(cancelledHtml),
			cancelledReturnTo: keptReturnTo.test(cancelledHtml),
			failedPasswordProvider: /Continue with Household/u.test(wrongPasswordHtml),
			failedPasswordReturnTo: keptReturnTo.test(wrongPasswordHtml),
		}, {
			uninvitedAdvice: true,
			uninvitedPasswordForm: false,
			cancelledAdvice: true,
			cancelledPasswordForm: true,
			cancelledReturnTo: true,
			failedPasswordProvider: true,
			failedPasswordReturnTo: true,
		});
		const fallbackCsrf = /name="_csrf" value="([^"]+)"/u.exec(cancelledHtml)?.[1];
		const fallbackReturnTo = /name="return_to" value="([^"]+)"/u.exec(cancelledHtml)?.[1];
		assert.ok(fallbackCsrf);
		assert.equal(fallbackReturnTo, returnTo);
		const recoveredByPassword = await submitLogin("/owner/login", {
			_csrf: fallbackCsrf, return_to: fallbackReturnTo, password: OWNER_PASSWORD,
		});
		assert.equal(location(recoveredByPassword), returnTo);
		assert.ok(cookie(recoveredByPassword, "pdpp_owner_session"));

		const machineAttempt = await authorize(await post("/owner/provider/login", {}), "sam");
		const machineCancellation = new URL(machineAttempt.callback);
		machineCancellation.searchParams.delete("code");
		machineCancellation.searchParams.set("error", "access_denied");
		const machineRefusal = await get(machineCancellation.href, machineAttempt.browser);
		assert.equal(machineRefusal.status, 400);
		assert.deepEqual(await machineRefusal.json(), { error: { code: "provider_cancelled" } });
		const ownership = await post("/owner/people/first-invite", { name: "Sam Rivera", signInName: "sam" }, admin);
		assert.equal(ownership.status, 200);
		assert.equal((await body<{ invitingAllowed: boolean }>(ownership)).invitingAllowed, true);
		const invite = await post("/owner/people/invites", { name: "Maya" }, admin);
		assert.equal(invite.status, 201);
		const token = new URLSearchParams(new URL((await body<{ link: string }>(invite)).link).hash.slice(1)).get("token")!;
		const duplicate = await authorize(await post("/owner/provider/invite", { token }), "sam");
		assert.equal((await get(duplicate.callback, duplicate.browser)).status, 409);
		assert.equal((await previewPeopleInvite(token))?.name, "Maya");

		const publicProvider = await get("/owner/provider");
		const inviteProof = await body<{ provider: { label: string }; csrfToken: string }>(publicProvider);
		assert.equal(inviteProof.provider.label, "Household");
		assert.ok(inviteProof.csrfToken);
		const providerCsrfCookie = cookie(publicProvider, OWNER_CSRF_COOKIE_NAME);
		const submitInviteSignIn = (fields: Record<string, string>, browser = "") => fetch(`${origin}/owner/provider/invite`, {
			method: "POST", redirect: "manual",
			headers: { Accept: "text/html", Cookie: [providerCsrfCookie, browser].filter(Boolean).join("; ") },
			body: new URLSearchParams({ _csrf: inviteProof.csrfToken, ...fields }),
		});
		const linked = await authorize(await submitInviteSignIn({ token }), "sam");
		const linkedPage = await fetch(linked.callback, {
			headers: { Accept: "text/html", Cookie: `${providerCsrfCookie}; ${linked.browser}` },
			redirect: "manual",
		});
		assert.equal(linkedPage.status, 409);
		const linkedBody = await linkedPage.text();
		assert.match(linkedBody, /That Household sign-in already has a DataConnect here\./u);
		assert.doesNotMatch(linkedBody, /name="confirmation"/u);
		assert.doesNotMatch(linkedBody, new RegExp(token, "u"));
		const retry = /name="retry" value="([^"]+)"/u.exec(linkedBody)?.[1];
		assert.ok(retry);
		const retryResponse = await submitInviteSignIn({ retry }, linked.browser);
		assert.equal(new URL(location(retryResponse)).searchParams.get("prompt"), "login");
		const another = await authorize(retryResponse, "maya");
		assert.equal((await get(another.callback, another.browser)).status, 200);
		assert.ok(await previewPeopleInvite(token), "choosing a different sign-in leaves the invite usable until confirmation");

		const cancelled = await authorize(await post("/owner/provider/invite", { token }), "maya");
		const denied = new URL(cancelled.callback);
		denied.searchParams.delete("code");
		denied.searchParams.set("error", "access_denied");
		assert.equal((await get(denied.href, cancelled.browser)).status, 400);
		assert.ok(await previewPeopleInvite(token), "a cancelled attempt does not spend the invite");

		const withdrawnInvite = await body<{ id: string; link: string }>(await post("/owner/people/invites", { name: "Alex" }, admin));
		const staleToken = new URLSearchParams(new URL(withdrawnInvite.link).hash.slice(1)).get("token")!;
		const staleAttempt = await authorize(await submitInviteSignIn({ token: staleToken }), "maya");
		assert.equal((await post(`/owner/people/invites/${withdrawnInvite.id}/cancel`, {}, admin)).status, 204);
		const staleReturn = new URL(staleAttempt.callback);
		staleReturn.searchParams.delete("code");
		staleReturn.searchParams.set("error", "access_denied");
		const unavailable = await fetch(staleReturn, {
			headers: { Accept: "text/html", Cookie: `${providerCsrfCookie}; ${staleAttempt.browser}` },
		});
		assert.equal(unavailable.status, 404);
		const unavailableBody = await unavailable.text();
		assert.match(unavailableBody, /This invite can’t be used any more\./u);
		assert.doesNotMatch(unavailableBody, /name="retry"|You can still use this invitation/u);

		const secondInvite = await post("/owner/people/invites", { name: "Maya" }, admin);
		assert.equal(secondInvite.status, 201);
		const secondToken = new URLSearchParams(new URL((await body<{ link: string }>(secondInvite)).link).hash.slice(1)).get("token")!;
		const competing = await authorize(await post("/owner/provider/invite", { token: secondToken }), "maya");
		const competingConfirmation = await fetch(competing.callback, {
			headers: { Accept: "text/html", Cookie: competing.browser }, redirect: "manual",
		});
		assert.equal(competingConfirmation.status, 200);
		const confirmationForm = await competingConfirmation.text();
		assert.match(confirmationForm, /Join as [^<]+ from Household\?/u);
		assert.match(confirmationForm, />Use a different sign-in<\/button>/u);
		assert.match(confirmationForm, /name="retry" value="[^"]+"/u);
		assert.doesNotMatch(confirmationForm, new RegExp(secondToken, "u"), "the hosted page contains an attempt handle, not the invitation secret");
		const competingProof = /name="confirmation" value="([^"]+)"/u.exec(confirmationForm)?.[1];
		const csrfToken = /name="_csrf" value="([^"]+)"/u.exec(confirmationForm)?.[1];
		assert.ok(competingProof);
		assert.ok(csrfToken, "the hosted confirmation renders the normal CSRF field");
		const joining = await authorize(await post("/owner/provider/invite", { token }), "maya");
		const confirmation = await get(joining.callback, joining.browser);
		assert.equal(confirmation.status, 200);
		const { confirmation: proof } = await body<{ confirmation: string }>(confirmation);
		assert.equal(await people.count(), 1, "returning from the provider does not admit anyone before confirmation");
		assert.equal((await post("/owner/provider/confirm", { confirmation: proof })).status, 400);
		const outcomes = await Promise.all([
			post("/owner/provider/confirm", { confirmation: proof }, joining.browser),
			fetch(`${origin}/owner/provider/confirm`, {
				method: "POST", redirect: "manual",
				headers: { Cookie: `${competing.browser}; ${cookie(competingConfirmation, OWNER_CSRF_COOKIE_NAME)}` },
				body: new URLSearchParams({ confirmation: competingProof, _csrf: csrfToken }),
			}),
		]);
		assert.deepEqual(outcomes.map((outcome) => outcome.status).sort(), [303, 409], "the same exact identity can join only once");
		const [winner, loser] = outcomes[0]?.status === 303 ? [token, secondToken] : [secondToken, token];
		const joined = outcomes.find((outcome) => outcome.status === 303)!;
		const refused = outcomes.find((outcome) => outcome.status === 409)!;
		assert.deepEqual(await refused.json(), { error: { code: "provider_identity_already_linked" } });
		assert.equal(location(joined), "/");
		const member = cookie(joined, "pdpp_owner_session");
		assert.equal((await body<{ isAdmin: boolean }>(await get("/owner/sessions", member))).isAdmin, false);
		assert.equal((await get("/owner/provider/config", member)).status, 404);
		const replacementWarning = await body<{ providerOnlyPeople: string[] }>(await get("/owner/provider/config", admin));
		assert.deepEqual(replacementWarning.providerOnlyPeople, ["Maya Rivera"]);
		assert.equal((await post("/owner/provider/config", {}, member)).status, 404);
		assert.equal((await post("/owner/provider/test", {}, member)).status, 404);
		assert.equal((await post("/owner/provider/enable", {}, member)).status, 404);
		const homeApps = await get("/_ref/app-access", member);
		assert.equal(homeApps.status, 200);
		assert.deepEqual((await body<{ data: unknown }>(homeApps)).data, [], "the new person's Home app read starts empty");
		assert.equal(await people.count(), 2);
		assert.equal(await previewPeopleInvite(winner), null);
		assert.ok(await previewPeopleInvite(loser), "the losing confirmation leaves its invitation usable");
		assert.equal((await post("/owner/provider/confirm", { confirmation: proof }, joining.browser)).status, 400);

		const activeBeforeReplacement = await readOidcConfig("active");
		const owner = await people.findBySubject(ownerSubject);
		assert.ok(owner);
		const replacementAdmin = await signInAs(origin, "sam", OWNER_PASSWORD);
		const testedBy = { personId: owner.personId, sessionHash: sessionHash(replacementAdmin) };
		const ownerSessions = getOwnerSessionStore();

		const revokedAdmin = await signInAs(origin, "sam", OWNER_PASSWORD);
		const revokeDraft = await configure();
		const revokeTest = await authorize(await post("/owner/provider/test", {
			revision: revokeDraft, currentPassword: OWNER_PASSWORD,
		}, revokedAdmin), "sam");
		const testedWhileLive = await get(revokeTest.callback, `${revokedAdmin}; ${revokeTest.browser}`);
		assert.equal(testedWhileLive.status, 200);
		const revokeRevision = (await body<{ revision: string }>(testedWhileLive)).revision;
		let reads = 0;
		let revoking = false;
		const readSession = ownerSessions.readSession.bind(ownerSessions);
		const revokeBeforeEnable = mock.method(ownerSessions, "readSession", async (...args: Parameters<typeof readSession>) => {
			const live = await readSession(...args);
			// Let the admin gate pass. Revoke after the handler reads the live
			// session but before it can enter the activation transaction.
			if (args[0] === sessionHash(revokedAdmin) && !revoking && ++reads === 2) {
				assert.ok(live);
				revoking = true;
				assert.equal((await post("/owner/logout", {}, revokedAdmin)).status, 204);
			}
			return live;
		});
		try {
			const revoked = await post("/owner/provider/enable", { revision: revokeRevision }, revokedAdmin);
			assert.equal(reads, 2, "the session was revoked after both route reads");
			assert.equal(revoked.status, 409, "ordinary logout wins before the fenced Enable");
			assert.deepEqual(await readOidcConfig("active"), activeBeforeReplacement);
		} finally {
			revokeBeforeEnable.mock.restore();
		}
		async function tryReplacement(clientId: string, subject = "household-sam") {
			const revision = await saveOidcDraft(ownerSubject, {
				issuer: fixture.issuer, clientId, clientSecret: "", label: "Updated household label",
			});
			assert.ok(revision);
			// The fixture supports one client. Seed the successful admin proof at
			// the persistence boundary to test activation for a second registration.
			assert.ok(await recordOidcTest({
				...testedBy, revision, identity: { issuer: fixture.issuer, subject, email: null, name: null, contact: null },
				testedUntil: Date.now() + 60_000,
			}));
			return await enableOidc(people, { ...testedBy, revision, passwordBackedInstallOwner: ownerSubject });
		}

		assert.equal(await tryReplacement("another-registration"), "provider_only_people",
			"a different client at the same issuer cannot replace Maya's only sign-in");
		assert.deepEqual(await readOidcConfig("active"), activeBeforeReplacement);
		const inFlight = await authorize(await post("/owner/provider/login", {}), "maya");
		const createSession = ownerSessions.createSession.bind(ownerSessions);
		const memberPerson = (await people.list()).find((person) => !person.isAdmin);
		assert.ok(memberPerson);
		const now = Math.floor(Date.now() / 1000);
		const sessionsBefore = await ownerSessions.listSessions(memberPerson.subjectId, now);
		const replaceAtSessionWrite = mock.method(ownerSessions, "createSession", async (...args: Parameters<typeof createSession>) => {
			assert.equal(await tryReplacement(fixture.clientId), "enabled", "the same registration can be updated");
			return await createSession(...args);
		});
		try {
			const staleLogin = await get(inFlight.callback, inFlight.browser);
			assert.equal(staleLogin.status, 403, "a config transition at the session write refuses the stale sign-in");
			assert.equal(staleLogin.headers.getSetCookie().some((value) => value.startsWith("pdpp_owner_session=")), false);
			assert.deepEqual(await ownerSessions.listSessions(memberPerson.subjectId, now), sessionsBefore);
		} finally {
			replaceAtSessionWrite.mock.restore();
		}
		const sameMember = await authorize(await post("/owner/provider/login", {}), "maya");
		const memberLogin = await get(sameMember.callback, sameMember.browser);
		assert.equal(memberLogin.status, 303, "Maya still signs in using the existing registration");
		const returningMember = cookie(memberLogin, "pdpp_owner_session");
		assert.equal((await body<{ isAdmin: boolean }>(await get("/owner/sessions", returningMember))).isAdmin, false);
		const mayaAccess = `/owner/people/${memberPerson.personId}/access`;
		assert.equal((await post(mayaAccess, { action: "pause" }, admin)).status, 204);
		const pausedLogin = await authorize(await submitLogin("/owner/provider/login", {}), "maya");
		const pausedPage = await finishHostedLogin(pausedLogin.callback, pausedLogin.browser);
		assert.equal(pausedPage.status, 403);
		assert.equal(pausedPage.headers.getSetCookie().some((value) => value.startsWith("pdpp_owner_session=")), false);
		const pausedHtml = await pausedPage.text();
		assert.equal(/Ask an admin for an invite/u.test(pausedHtml), false, "paused people should get general sign-in help");
		assert.match(pausedHtml, /This sign-in isn’t available/u);
		assert.match(pausedHtml, passwordForm);
		const pausedMachine = await authorize(await post("/owner/provider/login", {}), "maya");
		const pausedMachinePage = await get(pausedMachine.callback, pausedMachine.browser);
		assert.equal(pausedMachinePage.status, 403);
		assert.deepEqual(await pausedMachinePage.json(), { error: { code: "provider_person_unavailable" } });
		assert.equal((await post(mayaAccess, { action: "restore" }, admin)).status, 204);
		assert.equal(await tryReplacement(fixture.clientId, "household-sam-replaced"), "enabled");
		assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-sam" }), false,
			"changing the tested subject replaces the old hidden sign-in");
		assert.equal(await isOidcIdentityLinked({ issuer: fixture.issuer, subject: "household-sam-replaced" }), true);
		assert.equal(await tryReplacement(fixture.clientId), "enabled");
		// An Enable that committed but whose answer was lost: the repeat finds this admin's revision active.
		const repeated = await saveOidcDraft(ownerSubject, {
			issuer: fixture.issuer, clientId: fixture.clientId, clientSecret: "", label: "Updated household label",
		});
		assert.ok(repeated);
		assert.ok(await recordOidcTest({
			...testedBy, revision: repeated, identity: { issuer: fixture.issuer, subject: "household-sam", email: null, name: null, contact: null },
			testedUntil: Date.now() + 60_000,
		}));
		const enableRepeated = { ...testedBy, revision: repeated, passwordBackedInstallOwner: ownerSubject };
		assert.equal(await enableOidc(people, enableRepeated), "enabled");
		assert.equal(await enableOidc(people, enableRepeated), "enabled", "a repeat after a lost answer is done, not stale");
		assert.equal(await enableOidc(people, { ...enableRepeated, revision: "not-the-active-revision" }), "stale");
		// Another admin, already linked to the active service, does not find it enabled by someone else.
		assert.equal((await setPersonAdmin(ownerSubject, memberPerson.personId, true)).kind, "changed");
		try {
			assert.equal(await hasActiveOidcLink(repeated, memberPerson.subjectId), true, "the other admin is linked to it");
			assert.equal(
				await enableOidc(people, { ...enableRepeated, personId: memberPerson.personId, sessionHash: sessionHash(returningMember) }),
				"stale",
				"only the admin and session that enabled it find it enabled",
			);
			assert.equal(await enableOidc(people, { ...enableRepeated, personId: memberPerson.personId }), "stale");
		} finally {
			assert.equal((await setPersonAdmin(ownerSubject, memberPerson.personId, false)).kind, "changed");
		}

		await app.fastify.close();
		await closePostgresStorage();
		closeDb();
		restarted = await startServer({
			asPort: port, rsPort: 0, asPublicUrl: origin, dbPath,
			...(databaseUrl ? { databaseUrl, storageBackend: "postgres" } : {}),
			ownerAuthSubjectId: ownerSubject, quiet: true, autoEnrollEligibleSchedules: false,
			startClientEventDeliveryWorker: false,
		});
		const loginPage = await get("/owner/login");
		assert.equal(loginPage.status, 200);
		assert.match(await loginPage.text(), /Continue with Updated household label/u);
		const setupPage = await get("/setup");
		assert.equal(setupPage.status, 302, "provider-only restart cannot reopen first-run setup");
		assert.equal(setupPage.headers.get("location"), "/owner/login");
		assert.equal((await get("/owner/session")).status, 401);

		const restartAdmin = await authorize(await post("/owner/provider/login", {}), "sam");
		const adminLogin = await get(restartAdmin.callback, restartAdmin.browser);
		assert.equal(adminLogin.status, 303, "the provider-only admin signs in after restart");
		const providerAdmin = cookie(adminLogin, "pdpp_owner_session");
		assert.equal((await body<{ isAdmin: boolean }>(await get("/owner/sessions", providerAdmin))).isAdmin, true);
		const restartMember = await authorize(await post("/owner/provider/login", {}), "maya");
		const afterRestart = await get(restartMember.callback, restartMember.browser);
		assert.equal(afterRestart.status, 303, "the existing provider member signs in after restart");
		const afterRestartCookie = cookie(afterRestart, "pdpp_owner_session");
		assert.equal((await body<{ isAdmin: boolean }>(await get("/owner/sessions", afterRestartCookie))).isAdmin, false);
		assert.equal(await people.count(), 2);

		const providerOnlyDraft = await post("/owner/provider/config", {
			issuer: fixture.issuer, clientId: fixture.clientId, label: "Household verified again",
		}, providerAdmin);
		assert.equal(providerOnlyDraft.status, 201);
		const { revision: providerOnlyRevision } = await body<{ revision: string }>(providerOnlyDraft);
		const wrongMethod = await authorize(await post("/owner/provider/test", {
			revision: providerOnlyRevision, proofMethod: "provider",
		}, providerAdmin), "maya");
		assert.equal((await get(wrongMethod.callback, `${providerAdmin}; ${wrongMethod.browser}`)).status, 401,
			"the proof must use this admin's existing identity");
		const proofConfig = await readOidcConfig("draft");
		assert.ok(proofConfig);
		const reauthStart = await post("/owner/provider/test", {
			revision: proofConfig.revision, proofMethod: "provider",
		}, providerAdmin);
		assert.equal(new URL(location(reauthStart)).searchParams.get("prompt"), "login");
		const reauth = await authorize(reauthStart, "sam");
		const candidate = await authorize(await get(reauth.callback, `${providerAdmin}; ${reauth.browser}`), "sam");
		const candidateResult = await get(candidate.callback, `${providerAdmin}; ${candidate.browser}`);
		assert.equal(candidateResult.status, 200);
		assert.equal((await post("/owner/provider/enable", {
			revision: (await body<{ revision: string }>(candidateResult)).revision,
		}, providerAdmin)).status, 204);

		const mayaIdentity = { issuer: fixture.issuer, subject: "household-maya", email: null, name: null, contact: null };
		assert.equal((await changePersonAccess({ action: "remove", actorSubject: ownerSubject, targetPersonId: memberPerson.personId })).kind, "changed");
		assert.equal(await isOidcIdentityLinked(mayaIdentity), true, "reversible removal keeps the link");
		assert.equal((await changePersonAccess({ action: "restore", actorSubject: ownerSubject, targetPersonId: memberPerson.personId })).kind, "changed");
		const restored = await authorize(await post("/owner/provider/login", {}), "maya");
		const restoredLogin = await get(restored.callback, restored.browser);
		assert.equal(restoredLogin.status, 303, "the restored person can sign in");
		assert.equal((await setPersonAdmin(ownerSubject, memberPerson.personId, true)).kind, "changed");
		const pendingDraft = await saveOidcDraft(memberPerson.subjectId, {
			issuer: fixture.issuer, clientId: fixture.clientId, clientSecret: "", label: "Maya's draft",
		});
		assert.ok(pendingDraft);
		assert.equal(await recordOidcTest({
			personId: memberPerson.personId, sessionHash: sessionHash(cookie(restoredLogin, "pdpp_owner_session")), revision: pendingDraft,
			identity: mayaIdentity, testedUntil: Date.now() + 60_000,
		}), true);
		assert.equal((await changePersonAccess({ action: "remove", actorSubject: ownerSubject, targetPersonId: memberPerson.personId })).kind, "changed");
		assert.equal((await readOidcConfig("draft"))?.tested_oidc_subject, mayaIdentity.subject);
		await purgeExpiredPeople({
			now: Math.floor(Date.now() / 1000) + PERSON_REMOVAL_RETENTION_SECONDS,
			importBaseDir: dirname(dbPath),
			deleteConnection: async () => assert.fail("this person has no sources"),
		});
		assert.equal(await isOidcIdentityLinked(mayaIdentity), false, "the final purge erases the provider identity");
		const purgedDraft = await readOidcConfig("draft");
		assert.equal(purgedDraft?.tested_person_id, null);
		assert.equal(purgedDraft?.tested_oidc_subject, null);
		assert.equal(purgedDraft?.tested_session_id_hash, null);
		assert.equal(purgedDraft?.tested_until, null);
		assert.ok((await people.findBySubject(memberPerson.subjectId))?.purgedAt);
	} finally {
		setDefaultCACertificates(ca);
		await Promise.all([restarted ? closeTestServer(restarted) : app.fastify.close(), fixture.close()]);
	}
}

peopleTest("provider-setup-and-invite-issue-person-sessions", async () => {
	const postgresUrl = configuredPostgresTestUrl;
	const directory = await mkdtemp(join(tmpdir(), "pdpp-provider-restart-"));
	const dbPath = join(directory, "pdpp.sqlite");
	const previousRequired = process.env.PDPP_OWNER_AUTH_REQUIRED;
	const previousDataDir = process.env.PDPP_DATA_DIR;
	process.env.PDPP_OWNER_AUTH_REQUIRED = "1";
	process.env.PDPP_DATA_DIR = directory;
	try {
		await initDb(postgresUrl ? ":memory:" : dbPath);
		if (postgresUrl) {
			const databaseName = `pdpp_test_people_${randomBytes(4).toString("hex")}_1`;
			await withTemporaryPostgresDatabase({ connectionString: postgresUrl, databaseName }, async (databaseUrl) => {
				await initPostgresStorage({ backend: "postgres", databaseUrl });
				try {
					await providerJourney(dbPath, databaseUrl);
				} finally {
					await closePostgresStorage();
				}
			});
		} else {
			await providerJourney(dbPath);
		}
	} finally {
		closeDb();
		if (previousRequired === undefined) delete process.env.PDPP_OWNER_AUTH_REQUIRED;
		else process.env.PDPP_OWNER_AUTH_REQUIRED = previousRequired;
		if (previousDataDir === undefined) delete process.env.PDPP_DATA_DIR;
		else process.env.PDPP_DATA_DIR = previousDataDir;
		await rm(directory, { recursive: true, force: true });
	}
});

registerCompletenessCheck("people-provider-sign-in.test.ts");
