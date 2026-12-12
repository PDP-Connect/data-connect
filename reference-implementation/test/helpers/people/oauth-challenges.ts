// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

import type { ActingClient } from "./actors.ts";

export const CLIENT_REDIRECT = "https://client.example/callback";

/** Registers a public web client through the route. The signed-in caller, if any, becomes its owner. */
export async function registerClient(caller: Pick<ActingClient, "as">, name = "People protocol fixture"): Promise<string> {
	const reply = await caller.as("/oauth/register", {
		body: {
			application_type: "web",
			client_name: name,
			grant_types: ["authorization_code", "refresh_token"],
			redirect_uris: [CLIENT_REDIRECT],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		},
		method: "POST",
	});
	assert.equal(reply.status, 201, reply.text);
	return (reply.body as { client_id: string }).client_id;
}

/** The query of an authorization request that names no sources, so the person is asked to choose. */
export function authorizeQuery(clientId: string, state = "fixture"): URLSearchParams {
	return new URLSearchParams({
		client_id: clientId,
		code_challenge: createHash("sha256").update(randomBytes(16)).digest("base64url"),
		code_challenge_method: "S256",
		redirect_uri: CLIENT_REDIRECT,
		response_type: "code",
		state,
	});
}

/** The signed-in person starts an authorization request; the server parks it under an opaque challenge for them. */
export async function parkChallenge(person: Pick<ActingClient, "as">, clientId: string, state = "fixture"): Promise<string> {
	const reply = await person.as(`/oauth/authorize?${authorizeQuery(clientId, state)}`);
	assert.equal(reply.status, 302, reply.text);
	const location = reply.headers.get("location");
	assert.ok(location, "authorize redirected to the approval page");
	const challenge = new URL(location, "http://placeholder.invalid").searchParams.get("challenge");
	assert.match(challenge ?? "", /^cc_/u, "the redirect names the parked challenge");
	return challenge as string;
}
