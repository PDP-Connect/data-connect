// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, customFetch, jwtVerify, type JWTVerifyGetKey } from "jose";
import { DEFAULT_GROUPS_CLAIM, type GroupsEvidence, readServiceGroups } from "./people-admission.ts";
import { lookup as dnsLookup } from "node:dns/promises";
import { fetch as undiciFetch } from "undici";
import { createPinnedDispatcher, type DnsLookupAll, resolveAllowedAddresses } from "./ssrf-guard.ts";
import { createCredentialCipherFromEnv } from "./stores/credential-encryption.ts";

const SIGNATURE_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];
const REQUEST_MS = 5_000;
/** Each request to the provider ends by its own limit or by the attempt's deadline, whichever is first. */
const timeout = (deadline?: number) =>
	AbortSignal.timeout(Math.max(1, Math.min(REQUEST_MS, deadline === undefined ? REQUEST_MS : deadline - Date.now())));

/**
 * Providers' signing keys are shared by every sign-in that names the same
 * provider, so many people signing in at once cost one key fetch, not one each.
 * A key id nobody has seen refetches at most once per KEY_REFRESH_MS, which is
 * how a rotated key is picked up without letting an unknown key id make the
 * server fetch keys on every attempt.
 */
const KEY_REFRESH_MS = 5_000;
const KEY_CACHE_MS = 5 * 60_000;
const MAX_KEY_SETS = 8;
const keySets = new Map<string, JWTVerifyGetKey>();

function sharedKeys(issuer: string, jwks: URL): JWTVerifyGetKey {
	const id = `${issuer}\n${jwks.href}`;
	let keys = keySets.get(id);
	if (keys) keySets.delete(id);
	else {
		keys = createRemoteJWKSet(jwks, {
			timeoutDuration: REQUEST_MS,
			cooldownDuration: KEY_REFRESH_MS,
			cacheMaxAge: KEY_CACHE_MS,
			[customFetch]: (url, options) => fetch(url, { ...options, redirect: "error" }),
		});
		if (keySets.size >= MAX_KEY_SETS) keySets.delete(keySets.keys().next().value as string);
	}
	keySets.set(id, keys);
	return keys;
}

/** Tests only: forget every provider's cached keys. */
export function forgetProviderKeys(): void {
	keySets.clear();
}

/** The work ends by the deadline even when something it waits on, such as a key fetch, does not. */
async function byDeadline<T>(work: Promise<T>, deadline?: number): Promise<T> {
	if (deadline === undefined) return work;
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("The sign-in ran past its deadline")), Math.max(1, deadline - Date.now()));
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export interface OidcClient {
	issuer: string;
	client_id: string;
	sealed_client_secret: string | null;
}

export interface OidcIdentity {
	issuer: string;
	subject: string;
	email: string | null;
	/** What the service calls this person: its `name`, else `preferred_username`, else `email`. Null when it gave none. */
	name: string | null;
	/** What shows under the name in People: the service's email, else its username. */
	contact: string | null;
	/** The service's `picture` claim: an https URL for this person's picture, or null when it sent none usable. */
	picture?: string | null;
	/**
	 * The groups the service sent for this person, read once at the exchange under the claim name in force when the
	 * sign-in began (see `readServiceGroups`). Absent: not known (the service's userinfo answer was needed and failed).
	 */
	groups?: GroupsEvidence;
}

/** The longest name or contact kept from a service. Longer values are not used. */
const MAX_CLAIM_LENGTH = 100;

/** What DataConnect calls the install's first person until a name is known. A service claim never becomes it. */
const PLACEHOLDER_NAME = "admin";

function claimText(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const printable = Array.from(value, (character) => {
		const code = character.codePointAt(0) ?? 0;
		// C0 controls, DEL and the C1 range (U+0080 to U+009F, which includes U+0085).
		return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : character;
	}).join("");
	const text = printable.replace(/\s+/gu, " ").trim();
	return text.length >= 1 && text.length <= MAX_CLAIM_LENGTH ? text : null;
}

/** The service's `picture` claim when it is a usable https URL (no credentials, fragment, space or backslash). */
function pictureUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length > 2048) return null;
	try {
		return httpsUrl(value).href;
	} catch {
		return null;
	}
}

/** The name, contact and picture a sign-in service gave for a person, from the claims of its ID token. */
export function profileFromClaims(claims: Record<string, unknown>): Pick<OidcIdentity, "contact" | "email" | "name" | "picture"> {
	const email = claimText(claims.email);
	const username = claimText(claims.preferred_username);
	const name = [claimText(claims.name), username, email].find((candidate) => candidate !== null && candidate.toLowerCase() !== PLACEHOLDER_NAME);
	return {
		email: typeof claims.email === "string" ? claims.email : null,
		name: name ?? null,
		contact: email ?? username,
		picture: pictureUrl(claims.picture),
	};
}

/** A provider's subject: 1 to 255 characters, all ASCII and none a NUL. */
function isAsciiSubject(value: unknown): value is string {
	if (typeof value !== "string" || value.length < 1 || value.length > 255) return false;
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x01 || code > 0x7f) return false;
	}
	return true;
}

function httpsUrl(value: unknown): URL {
	if (typeof value !== "string" || value.includes("#") || /[\s\\]/u.test(value)) {
		throw new Error("Invalid HTTPS URL");
	}
	const url = new URL(value);
	if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid HTTPS URL");
	return url;
}

/** A person's picture as fetched from their sign-in service: the bytes and the image type they proved to be. */
export interface ServicePicture {
	bytes: Buffer;
	contentType: "image/png" | "image/jpeg" | "image/webp";
}

/** The largest picture kept from a service. Larger answers are not used. */
export const MAX_PICTURE_BYTES = 1024 * 1024;

type PictureResponse = Pick<Response, "body" | "headers" | "ok" | "status">;
export interface FetchServicePictureOptions {
	dnsLookupImpl?: DnsLookupAll;
	fetchImpl?: (input: Parameters<typeof undiciFetch>[0], init?: Parameters<typeof undiciFetch>[1]) => Promise<PictureResponse>;
}

// undici's Response and the DOM Response differ only in iterator typings that this code never touches.
const defaultPictureFetch = undiciFetch as unknown as NonNullable<FetchServicePictureOptions["fetchImpl"]>;

/** The image type the bytes themselves prove, or null when they are none of png, jpeg or webp. */
function sniffPictureType(bytes: Buffer): ServicePicture["contentType"] | null {
	if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
	return null;
}

/**
 * Fetch a person's picture from the URL their service sent, or null when it cannot be kept: not https, a host
 * resolving to anything but a global-unicast address (the same SSRF rule as the CIMD fetch: resolve, refuse
 * private/loopback, then pin the connection to the validated addresses so DNS cannot rebind), a redirect, a
 * non-image or oversize answer, or any failure. Never throws: a picture must not block sign-in.
 */
export async function fetchServicePicture(
	picture: string,
	{ dnsLookupImpl = async (hostname, options) => dnsLookup(hostname, options), fetchImpl = defaultPictureFetch }: FetchServicePictureOptions = {},
): Promise<ServicePicture | null> {
	let dispatcher: ReturnType<typeof createPinnedDispatcher> | null = null;
	try {
		const url = httpsUrl(picture);
		const resolved = await resolveAllowedAddresses(url.hostname, { dnsLookupImpl });
		if (!resolved.ok) return null;
		dispatcher = createPinnedDispatcher(resolved.addresses);
		const res = await fetchImpl(url.href, {
			dispatcher,
			headers: { Accept: "image/png, image/jpeg, image/webp" },
			redirect: "manual",
			signal: AbortSignal.timeout(REQUEST_MS),
		});
		if (!res.ok || !res.body) {
			await res.body?.cancel().catch(() => undefined);
			return null;
		}
		const declared = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
		if (declared !== "image/png" && declared !== "image/jpeg" && declared !== "image/webp") {
			await res.body.cancel().catch(() => undefined);
			return null;
		}
		const reader = res.body.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_PICTURE_BYTES) {
				await reader.cancel().catch(() => undefined);
				return null;
			}
			chunks.push(value);
		}
		const bytes = Buffer.concat(chunks);
		const contentType = sniffPictureType(bytes);
		return contentType !== null && contentType === declared ? { bytes, contentType } : null;
	} catch {
		return null;
	} finally {
		dispatcher?.close().catch(() => undefined);
	}
}

export function isOidcIssuer(value: string): boolean {
	try {
		return value.length <= 2048 && !value.includes("?") && Boolean(httpsUrl(value));
	} catch {
		return false;
	}
}

async function json(url: URL, init?: RequestInit, deadline?: number): Promise<Record<string, unknown>> {
	const res = await fetch(url, { ...init, redirect: "error", signal: timeout(deadline) });
	if (!res.ok) {
		await res.body?.cancel();
		throw new Error("OIDC endpoint refused the request");
	}
	// Bound discovery/token responses from the configured provider.
	const reader = res.body?.getReader();
	if (!reader) throw new Error("OIDC endpoint returned an empty response");
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > 128 * 1024) {
			await reader.cancel();
			throw new Error("OIDC response too large");
		}
		chunks.push(value);
	}
	const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid OIDC response");
	return body as Record<string, unknown>;
}

/**
 * The service's userinfo answer for the person the ID token named. Any failure, or an answer about someone else
 * (OIDC Core 5.3.2: its `sub` must equal the ID token's), reads as no answer: the sign-in then carries no groups
 * evidence at all (not known), never "not sent".
 */
async function userinfoClaims(endpoint: URL, accessToken: string, subject: string, deadline?: number): Promise<Record<string, unknown> | undefined> {
	try {
		const claims = await json(endpoint, { headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` } }, deadline);
		return claims.sub === subject ? claims : undefined;
	} catch {
		return undefined;
	}
}

export const newOidcSecret = () => randomBytes(32).toString("base64url");

function formEncode(value: string): string {
	return new URLSearchParams({ v: value }).toString().slice(2);
}

export async function startOidc(
	client: OidcClient,
	callback: string,
	state: string,
	signIn: "default" | "reauthenticate" | "choose-account" = "default",
	/** The claim that carries the person's groups at this service. */
	groupsClaim: string = DEFAULT_GROUPS_CLAIM,
) {
	const reauthenticate = signIn === "reauthenticate";
	const metadata = await json(new URL(`${client.issuer.replace(/\/$/u, "")}/.well-known/openid-configuration`));
	if (metadata.issuer !== client.issuer) throw new Error("Discovery issuer mismatch");
	const authorization = httpsUrl(metadata.authorization_endpoint);
	const token = httpsUrl(metadata.token_endpoint);
	const jwks = httpsUrl(metadata.jwks_uri);
	const advertised = metadata.id_token_signing_alg_values_supported;
	const algorithms = Array.isArray(advertised)
		? SIGNATURE_ALGORITHMS.filter((algorithm) => advertised.includes(algorithm))
		: [];
	if (!algorithms.length) throw new Error("No supported ID-token signing algorithm");
	// The userinfo answer is read only for groups the ID token does not carry, and only from a service that names one.
	let userinfo: URL | null = null;
	try {
		userinfo = metadata.userinfo_endpoint === undefined ? null : httpsUrl(metadata.userinfo_endpoint);
	} catch {
		userinfo = null;
	}
	const scopes = Array.isArray(metadata.scopes_supported) ? metadata.scopes_supported : [];
	const methods = metadata.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
	const authMethod = !client.sealed_client_secret ? "none" : Array.isArray(methods) && !methods.includes("client_secret_basic")
		? "client_secret_post" : "client_secret_basic";
	if (client.sealed_client_secret && (!Array.isArray(methods) || !methods.includes(authMethod))) {
		throw new Error("Unsupported token endpoint authentication method");
	}

	const verifier = newOidcSecret();
	const nonce = newOidcSecret();
	const params = new URLSearchParams({
		client_id: client.client_id,
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
		nonce,
		redirect_uri: callback,
		response_type: "code",
		// Groups are asked for only from a service whose discovery document lists the scope.
		scope: scopes.includes("groups") ? "openid profile email groups" : "openid profile email",
		state,
	});
	const requestedAt = Math.floor(Date.now() / 1000);
	if (reauthenticate) {
		params.set("prompt", "login");
		params.set("max_age", "0");
	} else if (signIn === "choose-account") {
		// Some providers (Keycloak) do not support select_account and silently reuse
		// their session, so the person can never switch. Ask for the account choice
		// only where discovery says it is supported; otherwise show the sign-in form.
		const prompts = metadata.prompt_values_supported;
		params.set("prompt", Array.isArray(prompts) && prompts.includes("select_account") ? "select_account" : "login");
	}
	for (const [key, value] of params) authorization.searchParams.set(key, value);

	return {
		authorization: authorization.href,
		// `deadline` (epoch ms) is when the attempt expires. The exchange cannot run past it.
		async exchange(code: string, responseIssuer: string | undefined, deadline?: number): Promise<OidcIdentity> {
			if ((responseIssuer !== undefined || metadata.authorization_response_iss_parameter_supported === true) &&
				responseIssuer !== client.issuer) throw new Error("Authorization issuer mismatch");
			const body = new URLSearchParams({
				code,
				code_verifier: verifier,
				grant_type: "authorization_code",
				redirect_uri: callback,
			});
			const headers: Record<string, string> = { Accept: "application/json" };
			if (authMethod === "client_secret_basic") {
				const secret = createCredentialCipherFromEnv().open(client.sealed_client_secret!);
				const credentials = `${formEncode(client.client_id)}:${formEncode(secret)}`;
				headers.Authorization = `Basic ${Buffer.from(credentials).toString("base64")}`;
			} else {
				body.set("client_id", client.client_id);
				if (authMethod === "client_secret_post") body.set("client_secret", createCredentialCipherFromEnv().open(client.sealed_client_secret!));
			}

			const result = await json(token, { method: "POST", body, headers }, deadline);
			if (typeof result.id_token !== "string") throw new Error("Provider returned no ID token");
			const { payload } = await byDeadline(jwtVerify(result.id_token, sharedKeys(client.issuer, jwks), {
				algorithms,
				audience: client.client_id,
				issuer: client.issuer,
				requiredClaims: ["sub", "iat", "exp", "nonce"],
				maxTokenAge: "10 minutes",
				clockTolerance: "30 seconds",
			}), deadline);
			if (reauthenticate && (typeof payload.auth_time !== "number" || !Number.isInteger(payload.auth_time) ||
				payload.auth_time < requestedAt - 30 || payload.auth_time > Math.floor(Date.now() / 1000) + 30)) {
				throw new Error("Provider did not prove a fresh sign-in");
			}
			const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
			if (audiences.length !== 1 || (payload.azp !== undefined && payload.azp !== client.client_id) ||
				payload.nonce !== nonce || !payload.sub || !isAsciiSubject(payload.sub)) {
				throw new Error("ID token did not match the sign-in");
			}
			// An email counts as who this is only when the service says it checked it; the contact shown under a name is display only.
			const email = typeof payload.email === "string" && payload.email_verified === true ? payload.email : null;
			const accessToken = typeof result.access_token === "string" ? result.access_token : null;
			const askUserinfo = payload[groupsClaim] === undefined && accessToken !== null ? userinfo : null;
			const fromUserinfo = askUserinfo && accessToken !== null
				? await userinfoClaims(askUserinfo, accessToken, payload.sub, deadline) : undefined;
			// Userinfo asked and not answered: what the groups are is not known, so this sign-in says nothing about them.
			const groups: GroupsEvidence | undefined = askUserinfo && fromUserinfo === undefined
				? undefined : { claim: groupsClaim, groups: readServiceGroups(groupsClaim, payload, fromUserinfo) };
			const profile = profileFromClaims(payload);
			// A picture the ID token did not carry may ride the userinfo answer already fetched for groups; never fetch
			// userinfo for the picture alone.
			if (!profile.picture && fromUserinfo) profile.picture = profileFromClaims(fromUserinfo).picture ?? null;
			return { issuer: client.issuer, subject: payload.sub, ...profile, email, ...(groups ? { groups } : {}) };
		},
	};
}
