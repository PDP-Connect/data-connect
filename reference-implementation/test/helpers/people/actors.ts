// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Who is acting. The several-people design (DESIGN §8) says authority never
 * comes from a setting, a URL or a shared cache. It comes from exactly one of
 * these five places, and every test in the people suite names which one it
 * is using. This is test support, not product code.
 *
 *   person_session     a person's browser session (cookie)
 *   app_approval       the approval a specific person gave an app or assistant
 *   credential_maker   the person who made a token, collector or webhook
 *   background_owner   the owner of the connection a background job touches
 *   admin_session      an admin's session plus being an admin
 *
 * `admin` is a flag on the actor only: the product has no admin concept yet.
 */

import type { PeopleWorld, Person, PersonId } from "./world.ts";

export const ACTOR_KINDS = [
	"person_session",
	"app_approval",
	"credential_maker",
	"background_owner",
	"admin_session",
] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

/** Which credential a `credential_maker` presents. */
export type MadeCredential = "owner_token" | "collector" | "webhook_secret";

export interface Actor {
	/** True only for an admin session. Never sent to the server. */
	readonly admin: boolean;
	/** Present when `kind` is `credential_maker`. */
	readonly credential?: MadeCredential;
	readonly kind: ActorKind;
	readonly person: PersonId;
	/** The subject the product should resolve this actor to. */
	readonly subject: string;
}

export interface ActorRequest {
	readonly body?: string | URLSearchParams | Record<string, unknown> | null;
	readonly headers?: Record<string, string>;
	readonly method?: string;
	/** Aborts the request, and the read of its body. */
	readonly signal?: AbortSignal;
}

export interface ActorResponse {
	readonly body: unknown;
	readonly headers: Headers;
	readonly status: number;
	readonly text: string;
}

export interface ActingClient {
	readonly actor: Actor;
	/** Authorization server surface (`/_ref/*`, `/owner/*`, consent, device). */
	readonly as: (path: string, init?: ActorRequest) => Promise<ActorResponse>;
	/** Resource server surface (`/v1/*`, `/mcp`). */
	readonly rs: (path: string, init?: ActorRequest) => Promise<ActorResponse>;
}

export function personActor(
	world: PeopleWorld,
	person: PersonId,
	kind: ActorKind = "person_session",
): Actor {
	const p = world.people[person];
	return {
		admin: kind === "admin_session" || p.admin,
		kind,
		person,
		subject: p.subject,
	};
}

export function credentialActor(
	person: PersonId,
	subject: string,
	credential: MadeCredential,
): Actor {
	return {
		admin: false,
		credential,
		kind: "credential_maker",
		person,
		subject,
	};
}

function credentialHeaders(
	p: Person,
	credential: MadeCredential,
): Record<string, string> {
	switch (credential) {
		case "owner_token":
			return { Authorization: `Bearer ${p.ownerToken}` };
		case "collector":
			return {
				Authorization: `Bearer ${p.collector.deviceToken}`,
				"X-PDPP-Collector-Protocol": p.collector.protocolVersion,
			};
		case "webhook_secret":
			return {};
		default:
			return {};
	}
}

function headersFor(actor: Actor, p: Person): Record<string, string> {
	switch (actor.kind) {
		case "person_session":
		case "admin_session":
			return { Cookie: p.sessionCookie };
		case "app_approval":
			return { Authorization: `Bearer ${p.app.accessToken}` };
		case "credential_maker":
			return credentialHeaders(p, actor.credential ?? "owner_token");
		case "background_owner":
			// Background work holds no credential; it runs inside the server. Tests
			// drive it through `world.runBackground`, not through HTTP.
			return {};
		default:
			return {};
	}
}

export async function sendActorRequest(
	base: string,
	path: string,
	headers: Record<string, string>,
	init: ActorRequest = {},
) {
	const raw = init.body;
	const isJson =
		raw !== null &&
		raw !== undefined &&
		typeof raw === "object" &&
		!(raw instanceof URLSearchParams);
	const response = await fetch(`${base}${path}`, {
		...(raw === undefined || raw === null
			? {}
			: {
					body: isJson
						? JSON.stringify(raw)
						: (raw as string | URLSearchParams),
				}),
		headers: {
			Accept: "application/json",
			...(isJson ? { "Content-Type": "application/json" } : {}),
			...headers,
			...init.headers,
		},
		method: init.method ?? "GET",
		redirect: "manual",
		...(init.signal ? { signal: init.signal } : {}),
	});
	const text = await response.text();
	let body: unknown = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = text;
	}
	return {
		body,
		headers: response.headers,
		status: response.status,
		text,
	} satisfies ActorResponse;
}

/**
 * Build a client that presents `actor`'s own authority against the running
 * world. To make person B act on person A's thing, build B's client and aim it
 * at A's ids: the credential is never swapped, because the whole point of the
 * suite is that the credential decides.
 */
export function actAs(world: PeopleWorld, actor: Actor): ActingClient {
	const person = world.people[actor.person];
	const headers = headersFor(actor, person);
	return {
		actor,
		as: (path, init) => sendActorRequest(world.asUrl, path, headers, init),
		rs: (path, init) => sendActorRequest(world.rsUrl, path, headers, init),
	};
}
