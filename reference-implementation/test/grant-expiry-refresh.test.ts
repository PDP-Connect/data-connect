// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A grant with an end date must stop working on that date, including the
 * ability to ask for a new access token.
 *
 * The access token an app holds is short-lived, but the app can trade its
 * refresh token for a new one. Before this fix the refresh path checked only
 * the stored grant status, so an app could keep refreshing after the end date
 * the person chose. Introspection of an access token minted before the end
 * date had the same blind spot.
 *
 * Both backends run the real OAuth code and refresh exchange; the end date is
 * moved by rewriting the stored grant (column and grant document together, as
 * the AS writes them).
 */

import { accessTokenIdOf } from "../lib/access-token-id.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	approveGrant,
	consentExchangeGrantIsLive,
	consumeConsentExchangeCode,
	createConsentExchangeCode,
	exchangeOAuthAuthorizationCode,
	exchangeOAuthRefreshToken,
	getGrantPackageAccess,
	introspect,
	issueOAuthAuthorizationCodeForDeviceCode,
	issueToken,
	revokeGrant,
} from "../server/auth.ts";
import { executeAsConsentExchange } from "../operations/as-consent-exchange/index.ts";
import { hasLivePackageMember, isGrantLive } from "../server/grant-lifecycle.ts";
import { getDb } from "../server/db.ts";
import {
	closePostgresStorage,
	postgresQuery,
} from "../server/postgres-storage.ts";
import {
	approveAndStageOAuthRequest,
	approveReviewedConsent,
	closeStorage,
	createPackage,
	OAUTH_CLIENT_ID,
	OAUTH_REDIRECT_URI,
	openStorage,
	rows,
	seedBase,
	type StorageSpec,
} from "./helpers/auth-kill-fixture.ts";
import { packageWithRefreshToken } from "./helpers/auth-kill-scenarios.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(
	configuredPostgresTestUrl,
);
const HOUR_MS = 60 * 60 * 1000;

async function withStorage(
	backend: "postgres" | "sqlite",
	run: (spec: StorageSpec) => Promise<void>,
): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pdpp-grant-expiry-"));
	const body = async (spec: StorageSpec): Promise<void> => {
		await openStorage(spec);
		try {
			await seedBase();
			await run(spec);
		} finally {
			await closeStorage(spec);
		}
	};
	try {
		if (backend === "sqlite") {
			await body({ backend, sqlitePath: join(dir, "auth.sqlite") });
			return;
		}
		await withTemporaryPostgresDatabase(
			{
				closeConnections: closePostgresStorage,
				connectionString: POSTGRES_URL as string,
				databaseName: `pdpp_test_grant_expiry_${process.pid}`,
			},
			(pgUrl) => body({ backend, pgUrl, sqlitePath: ":memory:" }),
		);
	} finally {
		rmSync(dir, { force: true, recursive: true });
	}
}

/** An OAuth app holding an access token and a refresh token for a fresh grant. */
async function appWithRefreshToken(spec: StorageSpec) {
	const approved = await approveAndStageOAuthRequest(spec);
	const delivery = await issueOAuthAuthorizationCodeForDeviceCode(
		approved.deviceCode,
		{
			grantId: approved.grantId,
			token: approved.token,
		},
	);
	const exchanged = await exchangeOAuthAuthorizationCode({
		clientId: OAUTH_CLIENT_ID,
		code: delivery?.code,
		codeVerifier: approved.pkce.verifier,
		redirectUri: OAUTH_REDIRECT_URI,
	});
	return {
		accessToken: exchanged.access_token as string,
		grantId: approved.grantId,
		refreshToken: exchanged.refresh_token as string,
	};
}

/** Give the grant an end date, in the column and in the stored grant document. */
async function setGrantEndDate(
	spec: StorageSpec,
	grantId: string,
	endDate: string,
): Promise<void> {
	const [row] = await rows<{ grant_json: string }>(
		spec,
		spec.backend === "postgres"
			? "SELECT grant_json::text AS grant_json FROM grants WHERE grant_id = ?"
			: "SELECT grant_json FROM grants WHERE grant_id = ?",
		[grantId],
	);
	assert.ok(row, "grant row exists");
	const document = JSON.stringify({
		...JSON.parse(row.grant_json),
		expires_at: endDate,
	});
	if (spec.backend === "postgres") {
		await postgresQuery(
			"UPDATE grants SET grant_digest = NULL, expires_at = $1, grant_json = $2::jsonb WHERE grant_id = $3",
			[endDate, document, grantId],
		);
	} else {
		getDb()
			.prepare(
				"UPDATE grants SET grant_digest = NULL, expires_at = ?, grant_json = ? WHERE grant_id = ?",
			)
			.run(endDate, document, grantId);
	}
	const [stored] = await rows<{ expires_at: string }>(
		spec,
		"SELECT expires_at FROM grants WHERE grant_id = ?",
		[grantId],
	);
	assert.equal(stored?.expires_at, endDate, "the end date was stored");
}

const refresh = (refreshToken: string) =>
	exchangeOAuthRefreshToken({ clientId: OAUTH_CLIENT_ID, refreshToken });

for (const backend of ["sqlite", "postgres"] as const) {
	const skip =
		backend === "postgres" && !POSTGRES_URL
			? "PDPP_TEST_POSTGRES_URL unset"
			: false;

	test(`package tokens reject mismatched child token bindings [${backend}]`, { skip }, () =>
		withStorage(backend, async (spec) => {
			const other = await createPackage(spec, 1);
			for (const column of ["grant_id", "subject_id", "client_id"] as const) {
				const pkg = await createPackage(spec, 1);
				assert.equal((await introspect(pkg.packageToken)).active, true);
				const sql = `UPDATE tokens SET ${column} = ? WHERE token_id = (SELECT token_id FROM grant_package_members WHERE package_id = ?)`;
				const value = column === "grant_id" ? other.childGrantIds[0] : "other";
				assert.ok(value);
				if (spec.backend === "postgres") {
					await postgresQuery(sql.replace("?", "$1").replace("?", "$2"), [value, pkg.packageId]);
				} else {
					getDb().prepare(sql).run(value, pkg.packageId);
				}
				assert.equal((await introspect(pkg.packageToken)).active, false, column);
			}
		}),
	);

	test(
		`an app can refresh before its grant's end date [${backend}]`,
		{ skip },
		() =>
			withStorage(backend, async (spec) => {
				const app = await appWithRefreshToken(spec);
				await setGrantEndDate(
					spec,
					app.grantId,
					new Date(Date.now() + HOUR_MS).toISOString(),
				);

				const refreshed = await refresh(app.refreshToken);
				assert.equal((await introspect(refreshed.access_token)).active, true);
				assert.equal((await introspect(app.accessToken)).active, true);
			}),
	);

	test(
		`an app cannot refresh, and its access token is inactive, after its grant's end date [${backend}]`,
		{ skip },
		() =>
			withStorage(backend, async (spec) => {
				const app = await appWithRefreshToken(spec);
				await setGrantEndDate(
					spec,
					app.grantId,
					new Date(Date.now() - 1000).toISOString(),
				);

				const introspected = await introspect(app.accessToken);
				assert.equal(introspected.active, false);
				await assert.rejects(
					() => refresh(app.refreshToken),
					(error: unknown) =>
						(error as { code?: string }).code === "invalid_grant" ||
						/invalid_grant/.test(String(error)),
				);
			}),
	);
}

const pastDate = () => new Date(Date.now() - 1000).toISOString();

async function packageWithRevokedMember(spec: StorageSpec) {
	const pkg = await createPackage(spec, 2);
	const [revokedGrantId] = pkg.childGrantIds;
	assert.ok(revokedGrantId);
	if (spec.backend === "postgres") {
		await postgresQuery(
			"UPDATE grant_package_members SET status = 'revoked' WHERE package_id = $1 AND grant_id = $2",
			[pkg.packageId, revokedGrantId],
		);
	} else {
		getDb()
			.prepare("UPDATE grant_package_members SET status = 'revoked' WHERE package_id = ? AND grant_id = ?")
			.run(pkg.packageId, revokedGrantId);
	}
	const liveGrantId = pkg.childGrantIds.find((grantId) => grantId !== revokedGrantId);
	assert.ok(liveGrantId);
	return { liveGrantId, pkg };
}

for (const backend of ["sqlite", "postgres"] as const) {
	const skip =
		backend === "postgres" && !POSTGRES_URL
			? "PDPP_TEST_POSTGRES_URL unset"
			: false;

	test(
		`lifecycle digests keep grant coverage across refresh rotation [${backend}]`,
		{ skip },
		() => withStorage(backend, async (spec) => {
			const app = await appWithRefreshToken(spec);
			const rotated = await refresh(app.refreshToken);
			const pkg = await packageWithRefreshToken(spec);
			const firstChild = pkg.childGrantIds[0];
			assert.ok(firstChild);
			await setGrantEndDate(spec, firstChild, pastDate());
			const rotatedPackage = await refresh(pkg.refreshToken);
			const verify = async (token: unknown, kind: string, grants: readonly string[]) => {
				assert.ok(typeof token === "string" && token.length > 0);
				const digest = createHash("sha256").update(token).digest("hex");
				const bindings = await rows<{ grant_id: string; token_kind: string; disabled_at: string | null }>(spec,
					`SELECT g.grant_id, c.token_kind, c.disabled_at FROM pdpp_lifecycle_credential_grants g
					JOIN pdpp_lifecycle_credentials c ON c.token_digest = g.token_digest
					WHERE g.token_digest = ? ORDER BY g.grant_id`, [digest]);
				assert.deepEqual(bindings.map(({ grant_id, token_kind, disabled_at }) => ({ grant_id, token_kind, disabled_at })),
					[...grants].sort().map((grant_id) => ({ grant_id, token_kind: kind, disabled_at: null })));
				assert.equal((await rows(spec, "SELECT 1 FROM pdpp_lifecycle_credentials WHERE token_digest = ?", [token])).length, 0);
			};
			await verify(app.accessToken, "access_token", [app.grantId]);
			await verify(app.refreshToken, "refresh_token", [app.grantId]);
			await verify(pkg.packageToken, "access_token", pkg.childGrantIds);
			await verify(pkg.refreshToken, "refresh_token", pkg.childGrantIds);
			await verify(rotated.access_token, "access_token", [app.grantId]);
			await verify(rotated.refresh_token, "refresh_token", [app.grantId]);
			await verify(rotatedPackage.access_token, "access_token", pkg.childGrantIds);
			await verify(rotatedPackage.refresh_token, "refresh_token", pkg.childGrantIds);
			await assert.rejects(revokeGrant(app.grantId, { ownerErasureSubjectId: "another-owner" }), /Not permitted/u);
			await revokeGrant(app.grantId, { ownerErasureSubjectId: "owner_local" });
			const instructionRows = () => rows<{
				instruction_id: string; ending: string; accepted_at: string; effective_at: string; receipt_reported_at: string | null;
			}>(spec, "SELECT instruction_id, ending, accepted_at, effective_at, receipt_reported_at FROM pdpp_lifecycle_grants WHERE grant_id = ?", [app.grantId]);
			const first = (await instructionRows())[0];
			assert.ok(first?.instruction_id);
			assert.equal(first.ending, "revoked");
			assert.equal(first.accepted_at, first.effective_at);
			assert.equal(first.receipt_reported_at, null);
			await revokeGrant(app.grantId, { ownerErasureSubjectId: "owner_local" });
			assert.deepEqual((await instructionRows())[0], first);
			await verify(app.accessToken, "access_token", [app.grantId]);
		}),
	);

	test(
		`no new access token is issued for a grant past its end date [${backend}]`,
		{ skip },
		() =>
			withStorage(backend, async (spec) => {
				const app = await appWithRefreshToken(spec);
				const endDate = pastDate();
				await setGrantEndDate(spec, app.grantId, endDate);
				await assert.rejects(
					() =>
						issueToken(app.grantId, "owner_local", OAUTH_CLIENT_ID, endDate),
					/expired/,
				);
			}),
	);

	test(
		`an approval code for a grant past its end date is not redeemed [${backend}]`,
		{ skip },
		() =>
			withStorage(backend, async (spec) => {
				const approved = await approveReviewedConsent(spec);
				const code = await createConsentExchangeCode({
					grant: approved.grant,
					grantId: approved.grantId,
					token: approved.token,
				});
				await setGrantEndDate(spec, approved.grantId, pastDate());
				assert.equal((await consumeConsentExchangeCode(code)).ok, false);
			}),
	);

	test(
		`consent redemption refuses an ended grant and accepts a live grant [${backend}]`,
		{ skip },
		(t) => {
			t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00Z") });
			return withStorage(backend, async (spec) => {
				const ended = await approveReviewedConsent(spec);
				const endedCode = await createConsentExchangeCode({
					grant: ended.grant,
					grantId: ended.grantId,
					token: ended.token,
				});
				await setGrantEndDate(spec, ended.grantId, pastDate());
				const endedResult = await consumeConsentExchangeCode(endedCode);
				assert.deepEqual(endedResult, { ok: false, reason: "expired" });
				assert.deepEqual(
					await executeAsConsentExchange(
						{ code: endedCode },
						{
							consumeConsentExchangeCode: () => ({
								ok: false,
								reason: endedResult.reason ?? "unknown",
							}),
						}
					),
					{
						errorCode: "invalid_grant",
						errorMessage: "Consent exchange code has expired",
						outcome: "failure",
						status: 410,
					}
				);

				const live = await approveReviewedConsent(spec);
				const liveCode = await createConsentExchangeCode({
					grant: live.grant,
					grantId: live.grantId,
					token: live.token,
				});
				assert.equal((await consumeConsentExchangeCode(liveCode)).ok, true);
			}).finally(() => t.mock.timers.reset());
		},
	);

	test(
		`consent package documents omit revoked members [${backend}]`,
		{ skip },
		() =>
			withStorage(backend, async (spec) => {
				const { liveGrantId, pkg } = await packageWithRevokedMember(spec);
				const code = await createConsentExchangeCode({
					grant: { package_id: pkg.packageId },
					grantId: pkg.packageId,
					token: pkg.packageToken,
				});
				const consent = await consumeConsentExchangeCode(code);
				assert.equal(consent.ok, true);
				const consentGrantIds =
					(consent.grant?.child_grants as { grant_id: string }[] | undefined)?.map((member) => member.grant_id) ?? [];
				assert.deepEqual(
					consentGrantIds,
					[liveGrantId],
				);
			}),
	);

	test(
		`resumed package documents omit revoked members [${backend}]`,
		{ skip },
		() =>
			withStorage(backend, async (spec) => {
				const { liveGrantId, pkg } = await packageWithRevokedMember(spec);
				const approved = await approveReviewedConsent(spec);
				if (spec.backend === "postgres") {
					await postgresQuery(
						"UPDATE pending_consents SET grant_id = $1, token_id = $2 WHERE device_code = $3",
						[pkg.packageId, accessTokenIdOf(pkg.packageToken), approved.deviceCode],
					);
				} else {
					getDb()
						.prepare("UPDATE pending_consents SET grant_id = ?, token_id = ? WHERE device_code = ?")
						.run(pkg.packageId, accessTokenIdOf(pkg.packageToken), approved.deviceCode);
				}
				const resumed = await approveGrant(approved.deviceCode);
				assert.deepEqual(
					(resumed.grant.child_grants as { grant_id: string }[]).map((member) => member.grant_id),
					[liveGrantId],
				);
			}),
	);

	test(
		`a package refreshes while one member grant is live, and stops when every member grant is past its end date [${backend}]`,
		{ skip },
		() =>
			withStorage(backend, async (spec) => {
				const pkg = await packageWithRefreshToken(spec);
				const [first, second, last] = pkg.childGrantIds;
				assert.ok(first && second && last);
				await setGrantEndDate(spec, first, pastDate());
				await setGrantEndDate(spec, second, pastDate());

				const refreshed = await refresh(pkg.refreshToken);
				assert.equal((await introspect(refreshed.access_token)).active, true);
				const access = await getGrantPackageAccess(pkg.packageId);
				assert.equal(
					(access?.members as unknown[] | undefined)?.length,
					1,
					"only the live member grant is readable",
				);

				await setGrantEndDate(spec, last, pastDate());
				await assert.rejects(
					() => refresh(refreshed.refresh_token as string),
					(error: unknown) => (error as { code?: string }).code === "invalid_grant",
				);
				const none = await getGrantPackageAccess(pkg.packageId);
				assert.equal(
					(none?.members as unknown[] | undefined)?.length ?? 0,
					0,
					"no member grant is readable",
				);
			}),
	);

	test(
		`a package whose every member grant has ended is not served by its package token or approval code, while another package is [${backend}]`,
		{ skip },
		() =>
			withStorage(backend, async (spec) => {
				const ended = await createPackage(spec, 2);
				const live = await createPackage(spec, 2);
				const codeFor = (pkg: typeof ended) =>
					createConsentExchangeCode({
						grant: { package_id: pkg.packageId },
						grantId: pkg.packageId,
						token: pkg.packageToken,
					});
				const endedCode = await codeFor(ended);
				const liveCode = await codeFor(live);
				await Promise.all(
					ended.childGrantIds.map((grantId) =>
						setGrantEndDate(spec, grantId, pastDate()),
					),
				);

				assert.equal((await introspect(ended.packageToken)).active, false);
				assert.equal((await introspect(live.packageToken)).active, true);
				assert.equal((await consumeConsentExchangeCode(endedCode)).ok, false);
				assert.equal((await consumeConsentExchangeCode(liveCode)).ok, true);
				await assert.rejects(() => codeFor(ended));
			}),
	);
}

const END_MS = Date.parse("2026-01-01T00:00:00Z");
const END_DATE = new Date(END_MS).toISOString();
const NOT_TEXT_ERROR = /must be text or null, got Date/;

/** A consent code for a grant that ends at END_DATE; its token ends then too, as the AS binds them. */
async function consentCodeEndingAt(spec: StorageSpec, endDate: string) {
	const approved = await approveReviewedConsent(spec);
	await setGrantEndDate(spec, approved.grantId, endDate);
	if (spec.backend === "postgres") {
		await postgresQuery("UPDATE tokens SET expires_at = $1 WHERE grant_id = $2", [endDate, approved.grantId]);
	} else {
		getDb().prepare("UPDATE tokens SET expires_at = ? WHERE grant_id = ?").run(endDate, approved.grantId);
	}
	return createConsentExchangeCode({
		grant: { ...approved.grant, expires_at: endDate },
		grantId: approved.grantId,
		token: approved.token,
	});
}

for (const backend of ["sqlite", "postgres"] as const) {
	const skip =
		backend === "postgres" && !POSTGRES_URL
			? "PDPP_TEST_POSTGRES_URL unset"
			: false;

	// An end time means "valid strictly before" (RFC 7519 section 4.1.4), so
	// refresh, consent redemption and introspection must all refuse at the
	// equal instant and all accept one millisecond earlier.
	test(
		`refresh, consent redemption and introspection refuse at the grant's exact end instant and accept one millisecond before [${backend}]`,
		{ skip },
		(t) => {
			t.mock.timers.enable({ apis: ["Date"], now: END_MS - 1000 });
			return withStorage(backend, async (spec) => {
				const app = await appWithRefreshToken(spec);
				await setGrantEndDate(spec, app.grantId, END_DATE);
				// The AS binds a token's end to its grant's end.
				// So does its refresh family: a renewed access token ends no later than the grant, or it does not
				// introspect as a token for that grant.
				if (spec.backend === "postgres") {
					await postgresQuery("UPDATE tokens SET expires_at = $1 WHERE grant_id = $2", [END_DATE, app.grantId]);
					await postgresQuery("UPDATE oauth_refresh_tokens SET expires_at = $1 WHERE grant_id = $2", [END_DATE, app.grantId]);
				} else {
					getDb().prepare("UPDATE tokens SET expires_at = ? WHERE grant_id = ?").run(END_DATE, app.grantId);
					getDb().prepare("UPDATE oauth_refresh_tokens SET expires_at = ? WHERE grant_id = ?").run(END_DATE, app.grantId);
				}
				const codeBefore = await consentCodeEndingAt(spec, END_DATE);
				const codeAt = await consentCodeEndingAt(spec, END_DATE);

				t.mock.timers.setTime(END_MS - 1);
				assert.equal((await introspect(app.accessToken)).active, true, "introspect, 1 ms before");
				assert.equal((await consumeConsentExchangeCode(codeBefore)).ok, true, "redeem, 1 ms before");
				const refreshed = await refresh(app.refreshToken);
				assert.ok(refreshed.access_token, "refresh, 1 ms before");
				// The family's own end is not under test below; the grant's end is.
				if (spec.backend === "postgres") {
					await postgresQuery("UPDATE oauth_refresh_tokens SET expires_at = NULL WHERE grant_id = $1", [app.grantId]);
				} else {
					getDb().prepare("UPDATE oauth_refresh_tokens SET expires_at = NULL WHERE grant_id = ?").run(app.grantId);
				}

				t.mock.timers.setTime(END_MS);
				const expiredTokens = [app.accessToken, refreshed.access_token];
				for (const token of expiredTokens) {
					const result = await introspect(token);
					assert.equal(result.active, false, "introspect before refused refresh");
					assert.equal(result.inactive_reason, "grant_expired", "before refused refresh");
				}
				const refreshAtEnd = () => refresh(refreshed.refresh_token as string);
				await assert.rejects(refreshAtEnd, { code: "invalid_grant" }, "refresh, at the end instant");
				assert.equal((await consumeConsentExchangeCode(codeAt)).ok, false, "redeem, at the end instant");
				for (const token of expiredTokens) {
					const result = await introspect(token);
					assert.equal(result.active, false, "introspect after refused refresh");
					assert.equal(result.inactive_reason, "grant_expired", "after refused refresh");
				}
				await assert.rejects(refreshAtEnd, {
					code: "invalid_grant",
					message: "Refresh token grant has expired",
				});
			}).finally(() => t.mock.timers.reset());
		},
	);
}

test("consent redemption and refresh share one end-time rule", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: END_MS - 1 });
	const row = (status: string, expiresAt: string | null) => ({ grant_expires_at: expiresAt, status });
	assert.equal(consentExchangeGrantIsLive(row("active", END_DATE)), true, "live 1 ms before the end");
	assert.equal(consentExchangeGrantIsLive(row("active", null)), true, "no end date is live");
	assert.equal(consentExchangeGrantIsLive(row("revoked", null)), false);
	t.mock.timers.setTime(END_MS);
	assert.equal(consentExchangeGrantIsLive(row("active", END_DATE)), false, "refused at the end instant");
	assert.equal(isGrantLive("active", END_DATE, END_MS - 1), true);
	assert.equal(isGrantLive("active", END_DATE, END_MS), false);
});

test(
	"the PostgreSQL codec returns grants.expires_at as text, and the consent check refuses any other type",
	{ skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" },
	() =>
		withStorage("postgres", async (spec) => {
			const app = await appWithRefreshToken(spec);
			const endDate = new Date(Date.now() + HOUR_MS).toISOString();
			await setGrantEndDate(spec, app.grantId, endDate);
			const [stored] = (
				await postgresQuery<{ grant_expires_at: unknown; status: string }>(
					"SELECT expires_at AS grant_expires_at, status FROM grants WHERE grant_id = $1",
					[app.grantId],
				)
			).rows;
			assert.ok(stored);
			assert.equal(typeof stored.grant_expires_at, "string");
			assert.equal(consentExchangeGrantIsLive(stored), true);

			// A timestamp column would come back from the codec as a Date.
			const [asDate] = (
				await postgresQuery<{ grant_expires_at: unknown }>(
					"SELECT (now() - interval '1 day') AS grant_expires_at",
				)
			).rows;
			assert.ok(asDate?.grant_expires_at instanceof Date);
			assert.throws(
				() => consentExchangeGrantIsLive({ grant_expires_at: asDate.grant_expires_at, status: "active" }),
				NOT_TEXT_ERROR,
			);
		}),
);

test("package liveness requires an active member, grant, and token", () => {
	const now = Date.parse("2026-01-01T00:00:00Z");
	const live = { expiresAt: null, grantStatus: "active", memberStatus: "active", tokenRevoked: false, tokenExpiresAt: null };
	const terminal = [
		{ ...live, memberStatus: "revoked" },
		{ ...live, tokenRevoked: true },
		{ ...live, grantStatus: "revoked" },
		{ ...live, expiresAt: "2025-12-31T00:00:00Z" },
		{ ...live, tokenExpiresAt: "2025-12-31T00:00:00Z" },
	];
	assert.equal(hasLivePackageMember([], now), false);
	assert.equal(hasLivePackageMember(terminal, now), false);
	assert.equal(hasLivePackageMember([...terminal, live], now), true);
});
