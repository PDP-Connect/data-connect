// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the AS Pushed Authorization Request (PAR) route family.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family` (§6).
//
// Covers:
//   POST /oauth/par — RFC 9126 pushed-authorization-request initiation
//
// Auth posture: none (public endpoint). Auth/grants are resolved inside the
// operation via the injected `initiateGrant` store capability.
//
// Canonical operation:
//   operations/as-par-create/index.ts → grant initiation, request_uri +
//     authorization_url + expires_in envelope, trace_context extraction

import { type AsParCreateStoreResult, executeAsParCreate } from "../../operations/as-par-create/index.ts";
import type { RouteArg } from "./_route-contract.ts";
import {
  parseAuthorizeAuthorizationDetails,
  requireAuthorizeString,
  requireRegisteredRedirectUri,
  validateAuthorizePkce,
} from "./as-consent-ui-helpers.ts";

// ─── Minimal structural types ────────────────────────────────────────────────

interface RouteRequest {
  readonly body: Record<string, unknown> | null | undefined;
  readonly headers?: Readonly<Record<string, unknown>>;
}

interface RegisteredClientLike {
  readonly metadata?: { redirect_uris?: string[] } | null;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
  setHeader: (name: string, value: string) => unknown;
  status: (code: number) => RouteResponse;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => Promise<void>;

interface AppLike {
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
}

const SOURCE_AUTHORIZATION_DETAILS_INVALID = "source.authorization_details_invalid";
const OAUTH_INVALID_AUTHORIZATION_DETAILS = "invalid_authorization_details";

// ─── Injected capabilities ───────────────────────────────────────────────────

export interface MountAsParContext {
  /** Generic error handler for unexpected thrown errors. */
  handleError: (res: unknown, err: unknown) => void;
  /** Initiates a new PAR grant in the consent store. */
  initiateGrant: (
    body: Record<string, unknown> | null | undefined,
    opts: { baseUrl: string; nativeManifest: unknown }
  ) => Promise<AsParCreateStoreResult> | AsParCreateStoreResult;
  /** The native manifest for this server instance, or null if not set. */
  nativeManifest: unknown;
  /** Resolves the full base URL for the running AS given the inbound request. */
  resolveBaseUrl: (req: RouteRequest) => string;
  /** Attaches a trace-id header to the response. */
  setReferenceTraceId: (res: unknown, traceId: string) => void;
  /** Standard (RFC 9126) requests only. Resolves a client to its registration, or null. */
  getRegisteredClient: (
    clientId: string,
    correlation: { requestId: string | null; traceId: string | null }
  ) => Promise<RegisteredClientLike | null> | RegisteredClientLike | null;
  /** Client authentication as the token endpoint does it; returns the authenticated client id or null. */
  authenticateOAuthTokenClient: (args: {
    audiences: readonly string[];
    baseUrl: string;
    clientAssertion: unknown;
    clientAssertionType: unknown;
    clientId: unknown;
  }) => Promise<string | null>;
  /** The values a client assertion may name as its audience. */
  resolveClientAssertionAudiences: (req: RouteRequest) => readonly string[];
  /** The issuer the app discovered; echoed as `iss` when the approval is answered. */
  resolveIssuer: (req: RouteRequest) => string;
  /** Holds the redirect, state and PKCE challenge of a pushed request until the owner answers. */
  stageOAuthAuthorizationCodeRequest: (args: {
    clientId: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    deviceCode: string;
    expiresInSeconds: number;
    issuer: string;
    redirectUri: string;
    state: string | null;
  }) => Promise<unknown>;
  /** Reads the staged-request key out of a request_uri. */
  parseRequestUri: (requestUri: string) => string | null;
  /** RFC 6749 Section 5.2 error body. */
  oauthError: (res: RouteResponse, status: number, code: string, description: string) => unknown;
}

// A form-encoded request, or any that carries all four of these, is a standard RFC 9126 request: it is judged by the
// pushed-request rules, not by the first-party body shape below, so an app that leaves out a parameter reads which one
// in an OAuth error. First-party callers send JSON; a JSON body with only some of the four is still refused as an
// unsupported field.
const STANDARD_REQUEST_MARKERS = ["response_type", "redirect_uri", "code_challenge", "code_challenge_method"];

function isStandardPushedRequest({ body, headers }: RouteRequest): boolean {
  if (/^application\/x-www-form-urlencoded\b/i.test(String(headers?.["content-type"] ?? ""))) return true;
  return !!body && typeof body === "object" && STANDARD_REQUEST_MARKERS.every((name) => name in body);
}

// RFC 6749 Section 5.2 / RFC 9126 Section 2.3 names for the failures a pushed request can have.
const PUSHED_REQUEST_ERROR_CODES: Record<string, string> = {
  "source.authorization_details_invalid": "invalid_authorization_details",
};

// ─── Route mount ─────────────────────────────────────────────────────────────

export function mountAsPar(app: AppLike, ctx: MountAsParContext): void {
  // RFC 9126-style PAR envelope semantics live in the canonical
  // `as.par.create` operation (operations/as-par-create). The host adapter
  // owns base-URL resolution from explicit opts or ambient env, native
  // manifest resolution, header propagation, and response writing.
  const standardRequest = async (req: RouteRequest, res: RouteResponse): Promise<void> => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      // RFC 9126 Section 2.1: the request_uri parameter is not part of a pushed request.
      if ("request_uri" in body) {
        return void ctx.oauthError(res, 400, "invalid_request", "request_uri must not be sent in a pushed request");
      }
      const clientId = requireAuthorizeString(body, "client_id");
      const baseUrl = ctx.resolveBaseUrl(req);
      try {
        await ctx.authenticateOAuthTokenClient({
          audiences: [...ctx.resolveClientAssertionAudiences(req), `${baseUrl.replace(/\/+$/, "")}/oauth/par`],
          baseUrl,
          clientAssertion: body.client_assertion,
          clientAssertionType: body.client_assertion_type,
          clientId,
        });
      } catch (err) {
        const e = err as { code?: string; message?: string };
        return void ctx.oauthError(res, 401, e.code ?? "invalid_client", e.message ?? "Client authentication failed");
      }
      const client = await ctx.getRegisteredClient(clientId, { requestId: null, traceId: null });
      if (!client) {
        return void ctx.oauthError(res, 401, "invalid_client", "Unknown client_id");
      }
      const redirectUri = requireAuthorizeString(body, "redirect_uri");
      const responseType = requireAuthorizeString(body, "response_type");
      const codeChallenge = requireAuthorizeString(body, "code_challenge");
      const codeChallengeMethod = requireAuthorizeString(body, "code_challenge_method");
      const state = typeof body.state === "string" ? body.state : null;
      validateAuthorizePkce({ codeChallenge, codeChallengeMethod, responseType });
      requireRegisteredRedirectUri(client, redirectUri);
      const details = parseAuthorizeAuthorizationDetails(body);
      if (!details) {
        return void ctx.oauthError(res, 400, "invalid_request", "authorization_details is required");
      }
      // Unrecognized parameters are ignored (RFC 6749 Section 3.1); only the ones above reach the grant.
      const output = await ctx.initiateGrant({ authorization_details: details, client_id: clientId, client_display: body.client_display, ...(typeof body.ui_locales === "string" ? { ui_locales: body.ui_locales } : {}) }, {
        baseUrl,
        nativeManifest: ctx.nativeManifest,
      });
      const deviceCode = ctx.parseRequestUri(output.request_uri);
      if (!deviceCode) {
        return void ctx.oauthError(res, 500, "server_error", "Unable to stage the pushed request");
      }
      await ctx.stageOAuthAuthorizationCodeRequest({
        clientId,
        codeChallenge,
        codeChallengeMethod,
        deviceCode,
        expiresInSeconds: output.expires_in || 300,
        issuer: ctx.resolveIssuer(req),
        redirectUri,
        state,
      });
      res.status(201).json({ expires_in: output.expires_in, request_uri: output.request_uri });
    } catch (err) {
      const e = err as { code?: string; message?: string };
      const code = PUSHED_REQUEST_ERROR_CODES[String(e.code)] ?? e.code ?? "invalid_request";
      return void ctx.oauthError(res, 400, code, e.message || "Pushed authorization request rejected");
    }
  };

  const handler: RouteHandler = async (req, res): Promise<void> => {
    // Pushed-request receipts are request-specific and must never be cached.
    res.setHeader("Cache-Control", "no-store");
    if (isStandardPushedRequest(req)) {
      return standardRequest(req, res);
    }
    try {
      const output = await executeAsParCreate(
        {
          baseUrl: ctx.resolveBaseUrl(req),
          body: req.body,
          nativeManifest: ctx.nativeManifest,
        },
        {
          initiateGrant: (body, opts) => ctx.initiateGrant(body, opts),
        }
      );
      if (output.traceContext?.request_id) {
        res.setHeader("Request-Id", output.traceContext.request_id);
      }
      if (output.traceContext?.trace_id) {
        ctx.setReferenceTraceId(res, output.traceContext.trace_id);
      }
      res.status(output.status).json(output.envelope);
    } catch (err) {
      ctx.handleError(res, mapParProtocolError(err));
    }
  };

  app.post("/oauth/par", { contract: "createPushedAuthorizationRequest" } as RouteArg<RouteHandler>, handler);
}

export function mapParProtocolError(err: unknown): unknown {
  if (!err || typeof err !== "object") {
    return err;
  }
  const source = err as { code?: unknown; message?: unknown } & Record<string, unknown>;
  if (source.code !== SOURCE_AUTHORIZATION_DETAILS_INVALID) {
    return err;
  }
  const mapped = new Error(typeof source.message === "string" ? source.message : String(err), { cause: err });
  Object.assign(mapped, source, { code: OAUTH_INVALID_AUTHORIZATION_DETAILS });
  return mapped;
}
