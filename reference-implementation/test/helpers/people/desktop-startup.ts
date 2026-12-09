// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { OWNER_SESSION_COOKIE_NAME } from "../../../server/owner-session.ts";
import { createPeopleStore } from "../../../server/stores/people-store.ts";

export const desktopOwnerSignInName = "river-admin";
const memberSignInName = "another-admin";
const memberPassword = "synthetic second person password";

export function requestDesktopOwner(
	origin: string,
	path: string,
	body?: object,
	cookie?: string,
): Promise<Response> {
	return fetch(new URL(path, origin), {
		redirect: "manual",
		...(body ? { body: JSON.stringify(body), method: "POST" } : {}),
		headers: {
			Accept: "application/json",
			...(body ? { "Content-Type": "application/json" } : {}),
			...(cookie ? { Cookie: cookie } : {}),
		},
	});
}

export function desktopSessionCookie(response: Response): string | undefined {
	return response.headers
		.getSetCookie()
		.find((header) => header.startsWith(`${OWNER_SESSION_COOKIE_NAME}=`))
		?.split(";", 1)[0];
}

/** Use the live invite flow to make a second admin alongside the install owner. */
export async function seedSecondDesktopAdmin(
	origin: string,
	password: string,
): Promise<void> {
	const soloLogin = await requestDesktopOwner(origin, "/owner/login", {
		password,
	});
	assert.equal(soloLogin.status, 302);
	const admin = desktopSessionCookie(soloLogin);
	assert.ok(admin);
	const firstInvite = await requestDesktopOwner(
		origin,
		"/owner/people/first-invite",
		{ signInName: desktopOwnerSignInName },
		admin,
	);
	if (firstInvite.status !== 200) assert.fail(`first-invite ${firstInvite.status}: ${await firstInvite.text()}`);
	const firstInviteBody = (await firstInvite.json()) as {
		invitingAllowed: boolean;
	};
	assert.equal(firstInviteBody.invitingAllowed, true);
	// An invitation shows who sent it, so the owner names themself first.
	const named = await requestDesktopOwner(origin, "/owner/me/name", { name: "Desktop Owner" }, admin);
	assert.equal(named.status, 204);
	const invite = await requestDesktopOwner(
		origin,
		"/owner/people/invites",
		{ name: "Second Person" },
		admin,
	);
	assert.equal(invite.status, 201);
	const inviteBody = (await invite.json()) as { link: string };
	const link = new URL(inviteBody.link);
	const token = new URLSearchParams(link.hash.slice(1)).get("token");
	assert.ok(token);
	const accepted = await requestDesktopOwner(origin, "/owner/invite/accept", {
		token,
		signInName: memberSignInName,
		password: memberPassword,
	});
	assert.equal(accepted.status, 201);
	const member = await createPeopleStore().findBySignInName(memberSignInName);
	assert.ok(member);
	const promotion = await requestDesktopOwner(
		origin,
		`/owner/people/${member.personId}/role`,
		{ role: "admin" },
		admin,
	);
	assert.equal(promotion.status, 204);
}

export async function signInSecondDesktopAdmin(
	origin: string,
): Promise<string> {
	const login = await requestDesktopOwner(origin, "/owner/login", {
		password: memberPassword,
		signInName: memberSignInName,
	});
	assert.equal(login.status, 302);
	const session = desktopSessionCookie(login);
	assert.ok(session);
	return session;
}

export async function disableDesktopInstallAdmin(
	origin: string,
	action: "pause" | "remove",
): Promise<void> {
	const session = await signInSecondDesktopAdmin(origin);
	const owner = await createPeopleStore().findBySignInName(
		desktopOwnerSignInName,
	);
	assert.ok(owner);
	const response = await requestDesktopOwner(
		origin,
		`/owner/people/${owner.personId}/access`,
		{ action },
		session,
	);
	assert.equal(response.status, 204);
}
