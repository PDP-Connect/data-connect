// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Server-only dashboard helpers for:
 * - internal AS/RS fetch targets
 * - browser-facing reference URLs on the composed Next origin
 * - owner-session forwarding (BFF cookie → AS)
 * - owner bearer minting (one AS call, `POST /oauth/owner_bearer`)
 *
 * Auth gating lives in two layers per the BFF / token-handler pattern:
 *   1. `proxy.ts` — optimistic UX redirect when the session cookie is absent.
 *   2. `verify-session.ts` (DAL) — authoritative AS check before any fetch.
 * This module is the BFF's outbound-call helper, not an auth gate — with one
 * exception: `getOwnerToken()` admits the current request before it hands
 * out the owner bearer (see `admitCurrentOwnerRequest`).
 */
import "server-only";
import { createHash } from "node:crypto";
import { unstable_rethrow } from "next/navigation";

import { cookies, headers } from "next/headers";
import { cache } from "react";
import { OWNER_AUTH_COOKIE_NAME, OWNER_BEARER_CACHE_ID_HEADER } from "pdpp-reference-implementation/owner-session-constants";
import {
  resolveReferenceBrowserOrigin,
  resolveReferenceTopology,
  stripTrailingSlash,
} from "pdpp-reference-implementation/reference-topology";
import { isOwnerSessionRequiredBody } from "./auth-errors.ts";
import { redirectToOwnerLogin } from "./login-redirect.ts";
import { ReferenceServerUnreachableError } from "./reference-server-unreachable.ts";

const CLIENT_ID = "dataconnect-console";

/**
 * One bearer per signed-in session, never one per process. The AS binds a bearer to the session that asked for it, and
 * the RS reads only the bearer, so a bearer cached for one person's session must never answer another person's
 * request. Keys are a hash of the session cookie; a request with no cookie (the open local posture) uses the "" key
 * only for its AS-confirmed cached bearer. Requests never join another request's pending mint: an open AS may admit a
 * retained cookie without validating it. The map is bounded so a long-lived process does not keep every session it
 * ever saw.
 */
const MAX_CACHED_SESSIONS = 256;
type OwnerBearer = { token: string; expiresAt: number };
const cachedTokens = new Map<string, OwnerBearer>();
// Tracks only the newest mint per key so a late result cannot replace the
// cache after a newer mint or sign-out. Pending promises stay request-local.
const inFlightMints = new Map<string, Promise<string>>();

async function sessionCacheKey(): Promise<string> {
  const cookieHeader = await getOwnerSessionCookieHeader();
  return cookieHeader ? createHash("sha256").update(cookieHeader).digest("hex") : "";
}

function rememberToken(key: string, bearer: OwnerBearer): void {
  cachedTokens.delete(key);
  cachedTokens.set(key, bearer);
  while (cachedTokens.size > MAX_CACHED_SESSIONS) {
    const oldest = cachedTokens.keys().next().value;
    if (oldest === undefined) break;
    cachedTokens.delete(oldest);
  }
}

function ensureLeadingSlash(value: string): string {
  return value.startsWith("/") ? value : `/${value}`;
}

async function getRequestOrigin(): Promise<string | null> {
  try {
    const headerList = await headers();
    const host = headerList.get("x-forwarded-host") ?? headerList.get("host");
    if (!host) {
      return null;
    }

    const protocol =
      headerList.get("x-forwarded-proto")?.split(",")[0]?.trim() ||
      (host.startsWith("localhost") || host.startsWith("127.0.0.1") ? "http" : "https");

    return `${protocol}://${host}`;
  } catch (error) {
    unstable_rethrow(error);
    return null;
  }
}

function resolveConfiguredReferenceOrigin(): string | null {
  const configured = process.env.PDPP_REFERENCE_ORIGIN?.trim();
  return configured ? stripTrailingSlash(configured) : null;
}

const referenceTopology = resolveReferenceTopology();

export function getAsInternalUrl(): string {
  return referenceTopology.asInternalUrl;
}

export function getRsInternalUrl(): string {
  return referenceTopology.rsInternalUrl;
}

export function getOwnerLoginPath(): string {
  return "/owner/login";
}

export function getReferencePublicPath(path: string): string {
  return ensureLeadingSlash(path);
}

export async function getReferencePublicOrigin(): Promise<string> {
  return resolveReferenceBrowserOrigin({
    explicitOrigin: resolveConfiguredReferenceOrigin(),
    requestOrigin: await getRequestOrigin(),
  });
}

export async function getReferencePublicUrl(path: string): Promise<string> {
  const origin = await getReferencePublicOrigin();
  return new URL(getReferencePublicPath(path), `${origin}/`).toString();
}

export async function toReferencePublicUrl(input: string): Promise<string> {
  if (!input) {
    return input;
  }
  if (input.startsWith("/")) {
    return getReferencePublicUrl(input);
  }

  try {
    const url = new URL(input);
    const origin = stripTrailingSlash(url.origin);
    const publicOrigin = await getReferencePublicOrigin();
    if (origin === stripTrailingSlash(publicOrigin)) {
      return url.toString();
    }

    if (origin === getAsInternalUrl() || origin === getRsInternalUrl()) {
      return new URL(`${url.pathname}${url.search}${url.hash}`, `${publicOrigin}/`).toString();
    }

    return url.toString();
  } catch (error) {
    unstable_rethrow(error);
    return input;
  }
}

export async function getOwnerSessionCookieHeader(): Promise<string | null> {
  try {
    const cookieStore = await cookies();
    const rawCookie = cookieStore.get(OWNER_AUTH_COOKIE_NAME)?.value ?? null;
    // The web process is not the authority for placeholder owner-auth.
    // In Docker and composed deployments the reference AS may be the only
    // process with PDPP_OWNER_PASSWORD, so server components must forward
    // the browser's AS-issued session cookie even when this process cannot
    // validate it locally. The AS re-validates on every `/_ref` request.
    return rawCookie ? `${OWNER_AUTH_COOKIE_NAME}=${rawCookie}` : null;
  } catch (error) {
    unstable_rethrow(error);
    return null;
  }
}

export async function withOwnerSessionCookie(init: RequestInit = {}): Promise<RequestInit> {
  const cookieHeader = await getOwnerSessionCookieHeader();
  if (!cookieHeader) {
    return init;
  }

  const requestHeaders = new Headers(init.headers);
  const existingCookie = requestHeaders.get("cookie");
  requestHeaders.set("cookie", existingCookie ? `${existingCookie}; ${cookieHeader}` : cookieHeader);

  return {
    ...init,
    headers: requestHeaders,
  };
}

export function isOwnerSessionGateEnabled(): boolean {
  return Boolean(process.env.PDPP_OWNER_PASSWORD);
}

/**
 * Ask the AS whether the current request has an admitted owner session or is
 * using the open local-development posture.
 */
const checkDashboardOwnerSession = cache(async () => {
  const key = await sessionCacheKey();
  const cached = cachedTokens.get(key);
  const candidate = cached && cached.expiresAt > Date.now() ? cached : undefined;
  const candidateId = candidate ? `tok_${createHash("sha256").update(candidate.token).digest("base64url")}` : null;
  const requestHeaders: Record<string, string> = { Accept: "application/json" };
  if (candidateId) requestHeaders[OWNER_BEARER_CACHE_ID_HEADER] = candidateId;
  const asUrl = getAsInternalUrl();
  let res: Response;
  try {
    res = await fetch(
      `${asUrl}/owner/session`,
      await withOwnerSessionCookie({
        cache: "no-store",
        headers: requestHeaders,
        method: "GET",
      })
    );
  } catch (err) {
    // biome-ignore lint/style/useErrorCause: see mintOwnerToken.
    throw new ReferenceServerUnreachableError(`Cannot reach authorization server at ${asUrl}`, err);
  }
  // `/owner/session` uses 204 for admission, including open local dev.
  // The separate cache confirmation applies only to the bearer sent with this check.
  if (res.status === 204) {
    const bearer = candidateId && res.headers.get(OWNER_BEARER_CACHE_ID_HEADER) === candidateId ? candidate : undefined;
    return { admitted: true, bearer, key };
  }
  const body = await res.text();
  if (res.status === 401 && isOwnerSessionRequiredBody(body)) return { admitted: false, key };
  throw new Error(`owner session check failed (${res.status}): ${body}`);
});

export async function readDashboardOwnerSession(): Promise<boolean> {
  return (await checkDashboardOwnerSession()).admitted;
}

export { ReferenceServerUnreachableError };

/**
 * Thrown by `authedFetch` and friends when the resource server returns a
 * non-OK HTTP status. Carries the status code so callers can branch on
 * `404` to render a graceful "stream unavailable" state instead of throwing
 * to the segment error boundary. Stream/connector visibility under owner
 * tokens is manifest-derived; once a stream is dropped from the manifest,
 * records-read endpoints return 404; that is an expected, recoverable
 * state for the dashboard, not a runtime error.
 */
export class ResourceServerHttpError extends Error {
  readonly status: number;
  readonly body: string;
  readonly path: string;

  constructor(path: string, status: number, body: string) {
    super(`RS ${path} failed (${status}): ${body}`);
    this.name = "ResourceServerHttpError";
    this.path = path;
    this.status = status;
    this.body = body;
  }
}

/**
 * Mint the console's owner bearer for `/v1/*` reads with one AS call,
 * server-to-server: `POST /oauth/owner_bearer` with the signed-in session's
 * cookie. The AS issues the bearer in a single transaction or answers an
 * error; it never leaves a pending device request that Home or Approvals
 * could list as an app asking for access.
 *
 * Why not the RFC 8628 device flow the console used before: its three calls
 * (`/oauth/device_authorization`, `/device/approve`, `/oauth/token`) leave an
 * approval request pending between the first two, and a person looking at
 * Home in that window saw "DataConnect console is asking to read your data".
 * The console is the owner's own first-party client, not a device a person
 * must approve.
 *
 * The POST uses `Content-Type: application/json` to use the documented CSRF
 * exemption (server/owner-auth.ts isJsonRequest): cross-origin JSON POSTs
 * need a CORS preflight and are not browser-forgeable. The session cookie is
 * forwarded so the AS binds the bearer to the signed-in owner.
 */
const BEARER_TOKEN_SYNTAX = /^[A-Za-z0-9\-._~+/]+=*$/;

async function mintOwnerToken(): Promise<OwnerBearer> {
  const asUrl = getAsInternalUrl();
  // Start at the beginning of the request and round down to match the AS's whole-second clock.
  const requestedAt = Math.floor(Date.now() / 1000) * 1000;

  let res: Response;
  try {
    res = await fetch(
      `${asUrl}/oauth/owner_bearer`,
      await withOwnerSessionCookie({
        body: JSON.stringify({ client_id: CLIENT_ID }),
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        method: "POST",
      })
    );
  } catch (err) {
    // ReferenceServerUnreachableError already threads `err` through to
    // Error's native `cause` (see its constructor in owner-token.ts); Biome's
    // syntactic check doesn't look inside a custom class to see that.
    // biome-ignore lint/style/useErrorCause: see comment above.
    throw new ReferenceServerUnreachableError(`Cannot reach authorization server at ${asUrl}`, err);
  }
  if (!res.ok) {
    const body = await res.text();
    if (res.status === 401 && isOwnerSessionRequiredBody(body)) {
      await redirectToOwnerLogin();
    }
    throw new Error(`owner_bearer failed (${res.status}): ${body}`);
  }
  // A 2xx body is not trusted: a token that is missing, blank or not bearer
  // syntax (RFC 6750 token68) must fail here, not become a cached "Bearer ..."
  // that every RS read then sends.
  const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
  if (typeof body?.access_token !== "string" || !BEARER_TOKEN_SYNTAX.test(body.access_token)) {
    throw new Error("owner_bearer answered without an access_token");
  }
  const ttl = body.expires_in;
  const expiresAt = typeof ttl === "number" && Number.isSafeInteger(ttl) && ttl > 0
    ? requestedAt + 1000 * ttl
    : requestedAt;
  return { token: body.access_token, expiresAt };
}

/**
 * Admit the current request to owner authority. Throws a login redirect when
 * the request is not the owner's.
 *
 * `getOwnerToken()` runs this before it returns ANY bearer: cached, in flight,
 * or newly minted. The RS checks only the bearer, so the cache is never
 * evidence that this request is authenticated (and it is keyed by session, so
 * it never carries a bearer from one person's session to another's).
 *
 * The console asks the AS about this request's cookie (`GET /owner/session`).
 * The AS checks the server-side session record and admits the open local-dev
 * posture itself. An absent console password never means "open" on its own.
 *
 * `cache()` scopes the result to one server request, so a render that fans
 * out to many RS reads asks once. It never carries a result across requests.
 */
async function readOwnerToken(force: boolean): Promise<string> {
  const { admitted, bearer, key } = await checkDashboardOwnerSession();
  if (!admitted) {
    cachedTokens.delete(key);
    inFlightMints.delete(key);
    await redirectToOwnerLogin();
  }
  if (!force) {
    const cached = cachedTokens.get(key);
    if (bearer && cached === bearer && bearer.expiresAt > Date.now()) {
      return bearer.token;
    }
  }
  const minting: Promise<string> = mintOwnerToken()
    .then((bearer) => {
      if (inFlightMints.get(key) === minting && bearer.expiresAt > Date.now()) {
        rememberToken(key, bearer);
      }
      return bearer.token;
    })
    .finally(() => {
      if (inFlightMints.get(key) === minting) {
        inFlightMints.delete(key);
      }
    });
  inFlightMints.set(key, minting);
  return minting;
}

// One render can recover an RS read by refreshing its bearer. Later reads in
// that render must use the replacement while keeping the same AS admission.
const requestOwnerToken = cache((): { promise?: Promise<string>; refreshRequested: boolean } => ({
  refreshRequested: false,
}));

export async function getOwnerToken(force = false): Promise<string> {
  const request = requestOwnerToken();
  if (!force && request.promise) return request.promise;

  // A failed refresh must not reuse the earlier session check's bearer.
  request.refreshRequested ||= force;
  const promise: Promise<string> = readOwnerToken(request.refreshRequested).catch((error: unknown) => {
    if (request.promise === promise) delete request.promise;
    throw error;
  });
  request.promise = promise;
  return promise;
}

export function clearOwnerToken(): void {
  cachedTokens.clear();
  inFlightMints.clear();
}

/** Whether this request already has a cached owner bearer for its session. */
export async function holdsOwnerTokenForCurrentSession(): Promise<boolean> {
  return cachedTokens.has(await sessionCacheKey());
}
