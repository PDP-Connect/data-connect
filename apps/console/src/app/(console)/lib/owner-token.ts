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
 * exception: `getOwnerToken()` admits the current request before it mints the
 * owner bearer, and holds nothing across requests (see `getOwnerToken`).
 */
import { isThisDeviceHost } from "pdpp-reference-implementation/this-device-host";
import "server-only";
import { unstable_rethrow } from "next/navigation";

import { cookies, headers } from "next/headers";
import { cache } from "react";
import { CONSOLE_BEARER_PROOF_ENV } from "pdpp-reference-implementation/reference-local-defaults";
import { OWNER_AUTH_COOKIE_NAME } from "pdpp-reference-implementation/owner-session-constants";
import {
  resolveReferenceBrowserOrigin,
  resolveReferenceTopology,
  stripTrailingSlash,
} from "pdpp-reference-implementation/reference-topology";
import { forwardingHeadersFor } from "../../../lib/forward-incoming-request.ts";
import { isOwnerSessionRequiredBody } from "./auth-errors.ts";
import { redirectToOwnerLogin } from "./login-redirect.ts";
import { ReferenceServerUnreachableError } from "./reference-server-unreachable.ts";

const CLIENT_ID = "dataconnect-console";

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
      (isThisDeviceHost(URL.parse(`http://${host}`)?.hostname) ? "http" : "https");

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

/**
 * `fetch` for every call the console makes to its own reference server (AS or
 * RS) from server code. The console's own connection is always loopback, so
 * it passes on where the request it is serving came from
 * (`forwardingHeadersFor`): with no owner password the server then answers
 * only a request that really comes from this device. Outside a request (no
 * incoming headers) the call goes as it is.
 *
 * Next hands server code the request's headers but not its method. The
 * locality rule reads the method only to refuse a cross-site browser write;
 * Next refuses a cross-site Server Action itself, and the Origin of any
 * cross-site write is still judged, so the request is judged as a read.
 */
export async function referenceFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  let incoming: Headers;
  try {
    incoming = new Headers(await headers());
  } catch (error) {
    unstable_rethrow(error);
    return fetch(input, init);
  }
  const requestHeaders = new Headers(init.headers);
  forwardingHeadersFor(incoming, "GET").forEach((value, name) => {
    requestHeaders.set(name, value);
  });
  return fetch(input, { ...init, headers: requestHeaders });
}

export function isOwnerSessionGateEnabled(): boolean {
  return Boolean(process.env.PDPP_OWNER_PASSWORD);
}

/**
 * Ask the AS whether the current request has an admitted owner session or is
 * using the open local-development posture.
 *
 * `cache()` scopes the answer to one server request, so a render that fans out
 * to many RS reads asks once. It never carries an answer across requests.
 */
const checkDashboardOwnerSession = cache(async (): Promise<boolean> => {
  const asUrl = getAsInternalUrl();
  let res: Response;
  try {
    res = await referenceFetch(
      `${asUrl}/owner/session`,
      await withOwnerSessionCookie({
        cache: "no-store",
        headers: { Accept: "application/json" },
        method: "GET",
      })
    );
  } catch (err) {
    // biome-ignore lint/style/useErrorCause: see mintOwnerToken.
    throw new ReferenceServerUnreachableError(`Cannot reach authorization server at ${asUrl}`, err);
  }
  // `/owner/session` uses 204 for admission, including open local dev.
  if (res.status === 204) return true;
  const body = await res.text();
  if (res.status === 401 && isOwnerSessionRequiredBody(body)) return false;
  throw new Error(`owner session check failed (${res.status}): ${body}`);
});

export async function readDashboardOwnerSession(): Promise<boolean> {
  return await checkDashboardOwnerSession();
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

async function mintOwnerToken(): Promise<string> {
  const asUrl = getAsInternalUrl();
  const proof = process.env[CONSOLE_BEARER_PROOF_ENV];

  let res: Response;
  try {
    res = await referenceFetch(
      `${asUrl}/oauth/owner_bearer`,
      await withOwnerSessionCookie({
        body: JSON.stringify({ client_id: CLIENT_ID }),
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          ...(proof ? { "x-pdpp-console-bearer-proof": proof } : {}),
        },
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
  // syntax (RFC 6750 token68) must fail here, not become a "Bearer ..." that
  // every RS read in the request then sends.
  const body = (await res.json().catch(() => null)) as { access_token?: unknown } | null;
  if (typeof body?.access_token !== "string" || !BEARER_TOKEN_SYNTAX.test(body.access_token)) {
    throw new Error("owner_bearer answered without an access_token");
  }
  return body.access_token;
}

/**
 * The console's owner bearer for the current server request, never for
 * anything longer.
 *
 * Nothing here outlives a request: no module-level cache, no shared in-flight
 * mint. The RS checks only the bearer, so a bearer held across requests could
 * answer a request whose person was never compared with the person it was
 * minted for. Instead each request admits itself with the AS (`GET
 * /owner/session` on its own cookie), then mints its own bearer
 * (`POST /oauth/owner_bearer` on the same cookie). A rejected admission
 * redirects to sign-in and never mints.
 *
 * `cache()` scopes the promise to one server request, so a render that fans out
 * to many RS reads mints once. `force` replaces the request's bearer: one
 * render can recover an RS read by minting again, and later reads in that
 * render use the replacement under the same admission. A failed mint is
 * dropped, so the next read in that request tries again instead of replaying
 * the failure.
 */
const requestOwnerToken = cache((): { promise?: Promise<string> } => ({}));

async function admitAndMint(): Promise<string> {
  if (!(await checkDashboardOwnerSession())) {
    await redirectToOwnerLogin();
  }
  return mintOwnerToken();
}

export async function getOwnerToken(force = false): Promise<string> {
  const request = requestOwnerToken();
  if (!force && request.promise) return request.promise;

  const promise: Promise<string> = admitAndMint().catch((error: unknown) => {
    if (request.promise === promise) delete request.promise;
    throw error;
  });
  request.promise = promise;
  return promise;
}
