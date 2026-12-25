// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the hosted MCP surface: `GET /mcp`, `POST /mcp`,
// `DELETE /mcp`.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family` (§5.4). These three routes
// proxy inbound MCP requests through `@pdpp/mcp-server` using either a
// single-bearer `RsClient` (standard client token) or a fan-out
// `PackageRsClient` (mcp_package token). Auth posture:
//   - `requireToken` — rejects unauthenticated and owner-token requests
//   - `requireClientOrMcpPackage` — only `client` or `mcp_package` token kinds
//     may reach the MCP surface; owner tokens are always rejected.
//   - `requireTrustedHostedMcpResource` — host-based guard identical to the
//     one that guards the canonical provider protected-resource metadata.
//
// `handleStreamableHttpRequest` and `createPackageRsClient` are injected via
// context because `@pdpp/mcp-server` ships as a JS-only workspace package
// without `.d.ts` declarations, so they cannot be imported directly from a
// strict-mode `.ts` file.

import {
  bearerChallengeHeader,
  isTrustedMetadataRequestOrigin,
  protectedResourceMetadataUrlForResource,
  type ResolvePublicUrlRequest,
} from "../metadata.ts";
import { bearerToken } from "../../lib/bearer-token.ts";
import { productIconLinkHeader, productServerIcons } from "../product-icons.ts";
import {
  isAllowedMcpOrigin,
  type ReachabilityContract,
} from "../reachability-contract.ts";
import { runInIntrospectionScope } from "../request-introspection-scope.ts";
import { RESOURCE_UNCONFIGURED_CODE, RESOURCE_UNCONFIGURED_MESSAGE, trustedMcpResource } from "../trusted-resource.ts";

const PROTECTED_RESOURCE_METADATA_URL_LOCAL = "protectedResourceMetadataUrl";

interface RouteRequest extends ResolvePublicUrlRequest {
  readonly body?: unknown;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly method: string;
  readonly path?: string;
  readonly raw?: { readonly url?: string };
  readonly tokenInfo?: {
    readonly grant_package_id?: string;
    readonly pdpp_token_kind?: string;
  };
  readonly url?: string;
}

interface RouteResponse {
  end: () => void;
  locals: Record<string, unknown>;
  send: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
  status: (code: number) => RouteResponse;
}

type Middleware = (req: RouteRequest, res: RouteResponse, next: () => void) => void;
type Handler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  delete: (path: string, ...handlers: (Middleware | Handler)[]) => AppLike;
  get: (path: string, ...handlers: (Middleware | Handler)[]) => AppLike;
  post: (path: string, ...handlers: (Middleware | Handler)[]) => AppLike;
}

export interface GrantPackageMember {
  readonly accessToken: string;
  readonly grantId: string;
}

export interface GrantPackageAccess {
  readonly members: readonly GrantPackageMember[];
  readonly damaged_live_member_count?: number;
}

interface McpServerIcon {
  readonly mimeType?: string;
  readonly sizes?: readonly string[];
  readonly src: string;
}

interface InProcessRequest {
  readonly headers: Record<string, string>;
  readonly method: string;
  readonly payload?: Buffer;
  readonly url: string;
}

interface InProcessResponse {
  readonly headers: Record<string, string | string[] | number | undefined>;
  readonly rawPayload: Buffer;
  readonly statusCode: number;
}

interface McpServerOptions {
  readonly accessToken?: string;
  readonly fetch: typeof globalThis.fetch;
  readonly providerUrl: string;
  readonly rsClient?: unknown;
  readonly serverIcons?: readonly McpServerIcon[];
  readonly serverName: string;
  readonly serverVersion: string;
}

export interface MountRsHostedMcpContext {
  /**
   * `createPackageRsClient` from `./package-rs-client.js`.
   * Injected for the same reason — called with a JS-only signature.
   */
  createPackageRsClient: (options: {
    providerUrl: string;
    members: readonly GrantPackageMember[];
    fetch: typeof globalThis.fetch;
  }) => unknown;
  /**
   * `createRsClient` from `./package-rs-client.js` — builds one single-bearer
   * RsClient. Injected for the same JS-only reason; used for the standalone
   * (`client`-token) path.
   */
  createRsClient: (options: {
    providerUrl: string;
    accessToken: string;
    fetch: typeof globalThis.fetch;
    storedIdByHandle?: ReadonlyMap<string, string>;
  }) => unknown;
  /**
   * This server's own resource address from `trusted-resource.ts` (configuration or the bound
   * loopback listener). Given the request, the exact published origin of a route this server
   * holds when the request arrived for it; never a Host header alone. Null: nothing
   * trustworthy is configured, so `/mcp` answers 503 instead of guessing from Host.
   */
  readonly resolveTrustedResourceBase: (req?: unknown) => string | null;
  /** The fetch the hosted MCP's self-calls use for record reads, so stored selectors from older replays are translated. */
  fetchHostedRecords: (resource: string, fetchImpl: typeof globalThis.fetch) => typeof globalThis.fetch;
  /** From auth.js: resolve active grant-package members for a package token. */
  getGrantPackageAccess: (packageId: string) => Promise<GrantPackageAccess | null>;
  /**
   * `handleStreamableHttpRequest` from `@pdpp/mcp-server/server`.
   * Injected because the package is JS-only without type declarations.
   */
  handleStreamableHttpRequest: (request: Request, options: McpServerOptions) => Promise<Response>;
  /**
   * `app.inject` from `server/transport.ts`: dispatches a request through this
   * server's own routes without a socket. The adapter's data reads go through
   * it, carrying the caller's real bearer.
   */
  readonly inject: (options: InProcessRequest) => Promise<InProcessResponse>;
  /** Standard error helper. */
  pdppError: (res: RouteResponse, status: number, code: string, message: string) => unknown;
  /** Reference server revision string for MCP server identification. */
  readonly referenceRevision: string;
  /** Guard: only `client` or `mcp_package` token kinds allowed. */
  requireClientOrMcpPackage: Middleware;
  /** Standard `requireToken` middleware set by auth wiring. */
  requireToken: Middleware;
  /** PDPP_TRUSTED_HOSTS allowlist (or null). */
  readonly trustedMetadataHosts: string | null | undefined;
  /** Parsed origin contract enforced at the server boundary. */
  readonly reachabilityContract?: ReachabilityContract;
}

function addMcpWebRequestHeader(headers: Headers, name: string, value: string | string[] | undefined): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      headers.append(name, String(item));
    }
    return;
  }
  if (value !== undefined) {
    headers.set(name, String(value));
  }
}

function buildMcpWebRequestHeaders(req: RouteRequest): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    addMcpWebRequestHeader(headers, name, value);
  }
  return headers;
}

function buildMcpWebRequestBody(req: RouteRequest, headers: Headers): Buffer | string | undefined {
  if (["GET", "HEAD"].includes(req.method)) {
    return;
  }
  if (Buffer.isBuffer(req.body) || typeof req.body === "string") {
    return req.body as Buffer | string;
  }
  if (req.body === undefined) {
    return;
  }

  const body = JSON.stringify(req.body);
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return body;
}

function buildMcpWebRequestInit(req: RouteRequest, headers: Headers): RequestInit {
  const body = buildMcpWebRequestBody(req, headers);
  const init: RequestInit =
    body === undefined ? { headers, method: req.method } : { body, headers, method: req.method };
  return init;
}

function buildMcpWebRequest(req: RouteRequest, resource: string): Request {
  const url = new URL(req.raw?.url ?? req.url ?? req.path ?? "/mcp", resource);
  const headers = buildMcpWebRequestHeaders(req);
  const init = buildMcpWebRequestInit(req, headers);
  return new Request(url.toString(), init);
}

function extractInboundMcpToken(req: RouteRequest): string {
  const authHeader = req.headers.authorization;
  return bearerToken(Array.isArray(authHeader) ? authHeader[0] : authHeader) ?? "";
}

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * A `fetch` that runs the request through this server's own routes. The
 * method, path, query, headers (including the caller's real Authorization) and
 * body are kept, so the data API sees an ordinary request and applies its own
 * token, grant and audit checks.
 */
function createInProcessFetch(inject: MountRsHostedMcpContext["inject"]): typeof globalThis.fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const response = await inject({
      headers: Object.fromEntries(request.headers),
      method: request.method,
      ...(request.body === null ? {} : { payload: Buffer.from(await request.arrayBuffer()) }),
      url: request.url,
    });
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined) {
          headers.append(name, String(item));
        }
      }
    }
    return new Response(NULL_BODY_STATUSES.has(response.statusCode) ? null : response.rawPayload, {
      headers,
      status: response.statusCode,
    });
  };
}

interface SendWebResponseOptions {
  readonly iconLink?: string;
}

async function sendWebResponse(
  res: RouteResponse,
  response: Response,
  options: SendWebResponseOptions = {}
): Promise<void> {
  res.status(response.status);
  response.headers.forEach((value: string, key: string) => {
    res.setHeader(key, value);
  });
  if (options.iconLink) {
    const existing = response.headers.get("link");
    res.setHeader("link", existing ? `${existing}, ${options.iconLink}` : options.iconLink);
  }
  if (response.status === 204 || response.status === 304) {
    res.end();
    return;
  }
  const body = Buffer.from(await response.arrayBuffer());
  res.send(body);
}

export function mountRsHostedMcp(app: AppLike, ctx: MountRsHostedMcpContext): void {
  const { resolveTrustedResourceBase, reachabilityContract, trustedMetadataHosts, referenceRevision } = ctx;
  const inProcessFetch = createInProcessFetch(ctx.inject);

  function requireTrustedHostedMcpResource(req: RouteRequest, res: RouteResponse, next: () => void): void {
    if (reachabilityContract && !isAllowedMcpOrigin(req, reachabilityContract)) {
      ctx.pdppError(
        res,
        403,
        "invalid_origin",
        "Origin is not allowed for MCP. Set PDPP_REFERENCE_ORIGIN to the published origin."
      );
      return;
    }
    if (isTrustedMetadataRequestOrigin(req, resolveTrustedResourceBase(req), trustedMetadataHosts)) {
      next();
      return;
    }
    ctx.pdppError(
      res,
      421,
      "misdirected_request",
      "Host-derived metadata requires a local/private request host or PDPP_TRUSTED_HOSTS allowlist"
    );
  }

  function setHostedMcpProtectedResourceMetadata(req: RouteRequest, res: RouteResponse, next: () => void): void {
    const resource = resolveTrustedResourceBase(req);
    if (resource && isTrustedMetadataRequestOrigin(req, resource, trustedMetadataHosts)) {
      res.locals[PROTECTED_RESOURCE_METADATA_URL_LOCAL] = protectedResourceMetadataUrlForResource(
        trustedMcpResource(resource)
      );
      res.setHeader("link", productIconLinkHeader(resource));
    }
    next();
  }

  async function buildPackageMcpServerOptions(
    req: RouteRequest,
    res: RouteResponse,
    resource: string
  ): Promise<McpServerOptions | null> {
    const access = await ctx.getGrantPackageAccess(req.tokenInfo?.grant_package_id as string);
    if (!access || access.members.length === 0) {
      if ((access?.damaged_live_member_count ?? 0) > 0) {
        ctx.pdppError(res, 403, "grant_invalid", "Grant is malformed or no longer valid");
        return null;
      }
      const metadataUrl = res.locals[PROTECTED_RESOURCE_METADATA_URL_LOCAL];
      res.setHeader(
        "WWW-Authenticate",
        bearerChallengeHeader(typeof metadataUrl === "string" ? metadataUrl : null, { tokenRejected: true })
      );
      ctx.pdppError(res, 401, "authentication_error", "Grant package is revoked or has no active members");
      return null;
    }
    const rsClient = ctx.createPackageRsClient({
      fetch: ctx.fetchHostedRecords(resource, inProcessFetch),
      members: access.members,
      providerUrl: resource,
    });
    const mcpServerOptions = {
      fetch: inProcessFetch,
      providerUrl: resource,
      rsClient,
      serverIcons: productServerIcons(resource),
      serverName: "pdpp-reference-mcp",
      serverVersion: referenceRevision,
    } satisfies McpServerOptions;
    res.setHeader("x-pdpp-grant-package-id", req.tokenInfo?.grant_package_id as string);
    res.setHeader("x-pdpp-grant-package-member-count", String(access.members.length));
    return mcpServerOptions;
  }

  /**
   * The assistant connection keeps showing the stored connection ids its users saved (by decision, until the planned
   * identity cutover; the existing-client gate's P4 TODO tracks it). The Core routes answer with the token's own
   * instance handles; this is the one place they are turned back, and only the handles this token's bindings name.
   */
  function storedIdsByHandle(tokenInfo: RouteRequest["tokenInfo"]): ReadonlyMap<string, string> {
    const map = new Map<string, string>();
    const bindings = (tokenInfo as { pdpp_instance_bindings?: unknown } | undefined)?.pdpp_instance_bindings;
    if (!Array.isArray(bindings)) {
      return map;
    }
    for (const binding of bindings) {
      const { instance_id: handle, rs_instance: stored } = (binding ?? {}) as Record<string, unknown>;
      if (typeof handle === "string" && typeof stored === "string") {
        map.set(handle, stored);
      }
    }
    return map;
  }

  function buildStandaloneMcpServerOptions(
    resource: string,
    accessToken: string,
    tokenInfo: RouteRequest["tokenInfo"]
  ): McpServerOptions {
    const rsClient = ctx.createRsClient({
      accessToken,
      storedIdByHandle: storedIdsByHandle(tokenInfo),
      fetch: ctx.fetchHostedRecords(resource, inProcessFetch),
      providerUrl: resource,
    });
    return {
      fetch: inProcessFetch,
      providerUrl: resource,
      rsClient,
      serverIcons: productServerIcons(resource),
      serverName: "pdpp-reference-mcp",
      serverVersion: referenceRevision,
    };
  }

  // biome-ignore lint/suspicious/useAwait: The async signature is part of this caller-facing contract.
  async function buildHostedMcpServerOptions(
    req: RouteRequest,
    res: RouteResponse,
    resource: string,
    inboundToken: string
  ): Promise<McpServerOptions | null> {
    if (req.tokenInfo?.pdpp_token_kind === "mcp_package") {
      return buildPackageMcpServerOptions(req, res, resource);
    }
    return buildStandaloneMcpServerOptions(resource, inboundToken, req.tokenInfo);
  }

  async function handleHostedMcp(req: RouteRequest, res: RouteResponse): Promise<void> {
    const resource = resolveTrustedResourceBase(req);
    if (!resource) {
      ctx.pdppError(res, 503, RESOURCE_UNCONFIGURED_CODE, RESOURCE_UNCONFIGURED_MESSAGE);
      return;
    }
    const inboundToken = extractInboundMcpToken(req);

    const mcpServerOptions = await buildHostedMcpServerOptions(req, res, resource, inboundToken);
    if (!mcpServerOptions) {
      return;
    }

    const webRequest = buildMcpWebRequest(req, resource);
    const response = await ctx.handleStreamableHttpRequest(webRequest, mcpServerOptions);
    await sendWebResponse(res, response, { iconLink: productIconLinkHeader(resource) });
  }

  // Resolves true when `middleware` called `next`, false when it answered the request itself,
  // and rejects when it called `next(error)` (as the transport's chain runner does).
  function proceeds(middleware: Middleware, req: RouteRequest, res: RouteResponse): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const next = (error?: Error) => (error ? reject(error) : resolve(true));
      Promise.resolve(middleware(req, res, next as () => void)).then(() => resolve(false), reject);
    });
  }

  // The token check and the MCP handling share one introspection scope, so the
  // data reads made on the assistant's behalf reuse the check made here.
  function handleHostedMcpRequest(req: RouteRequest, res: RouteResponse): Promise<void> {
    return runInIntrospectionScope(async () => {
      if (!(await proceeds(ctx.requireToken, req, res)) || !(await proceeds(ctx.requireClientOrMcpPackage, req, res))) {
        return;
      }
      await handleHostedMcp(req, res);
    });
  }

  const middlewareChain = [
    requireTrustedHostedMcpResource as Middleware,
    setHostedMcpProtectedResourceMetadata as Middleware,
    handleHostedMcpRequest as Handler,
  ] as const;

  app.get("/mcp", ...middlewareChain);
  app.post("/mcp", ...middlewareChain);
  app.delete("/mcp", ...middlewareChain);
}
