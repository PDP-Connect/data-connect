// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Reference-only owner-session provider-authorization lifecycle.
//
// This module implements task 6.3 of the `complete-self-service-connection-onboarding`
// OpenSpec change: provider callback/token exchange SHALL materialize active
// connections only after authorization and required account inventory or
// connection test succeeds.
//
// Two routes are exported:
//
//   POST /_ref/connectors/:connectorId/provider-auth-initiate
//     Owner-session only. Verifies provider-app deployment readiness, mints a
//     signed state token (CSRF-bound to the owner session), and delegates to the
//     injectable ProviderAuthExchanger to produce the authorization URL.  Returns
//     a typed `open_provider_auth` next step with the URL — no connection row is
//     written here.
//
//   GET /_ref/provider-auth/callback
//     No bearer. Validates the `state` parameter (owner-session-bound nonce),
//     exchanges `code` via the injectable exchanger, runs the injectable account
//     inventory/connection test, and only then upserts an `active` connector
//     instance.  A failed exchange, bad/expired state, or failed inventory/test
//     leaves no active connector instance.
//
// Both routes are OWNER-SESSION surfaces: they never accept owner-agent bearer
// tokens, MCP bearer tokens, or grant-scoped tokens. Provider tokens never
// appear in any response body, audit event, or log.
//
// Injectable interfaces allow deterministic test coverage without live provider
// credentials (see spec requirement: "No live provider credentials").

import { createHash, timingSafeEqual } from "node:crypto";
import { COUNT_LANGUAGE, countWords } from "@pdpp/display/plain-words";
import { buildConnectionSetupPlan, type ProofProvenance } from "../connection-setup-plan.ts";
import type { MiddlewareHandler, PdppErrorFn, RouteArg } from "./_route-contract.ts";

// ---------------------------------------------------------------------------
// Injectable provider-auth exchanger interface
// ---------------------------------------------------------------------------

/** Authorization URL + extra metadata returned by the exchanger's initiate step. */
export interface ProviderAuthInitiateResult {
  /** The URL the owner must open in a browser to authorize. */
  readonly authorizationUrl: string;
}

/** Tokens returned by a successful code exchange. Treated as opaque within this module. */
export interface ProviderAuthTokens {
  readonly accessToken: string;
  readonly expiresAt?: string | null;
  readonly refreshToken?: string | null;
  readonly tokenKind: string;
}

/** One account returned by inventory. */
export interface ProviderAccount {
  /** Stable provider account ID used as the source binding key. */
  readonly accountId: string;
  /** Display label for the account (e.g. email address). */
  readonly displayLabel?: string | null;
  /** Non-secret provider/account metadata persisted on the connector instance. */
  readonly sourceBinding?: Record<string, unknown> | null;
}

/**
 * The one connector release and app settings a provider sign-in uses from start to finish: the release a run
 * uses (a verified catalog install, or the developer copy the owner chose) and the app settings saved for it,
 * read once. Every stage of one sign-in reads only this object.
 */
export interface ProviderSignInRelease {
  /** App settings read once for this release: the env view readiness reads, keyed as the setup plan reads it. */
  readonly deploymentEnv: Readonly<Record<string, string | undefined>>;
  /** Answers the adapter's app-settings questions from the values read once for this release. */
  readonly deploymentConfigResolver: (args: {
    readonly identityGroup: string;
    readonly logicalKey: string;
    readonly envAlias?: string | null;
  }) => Promise<string | null>;
  /**
   * Opaque. Equal for two reads only when the release and its app settings are the same. A pending sign-in
   * records it at start, and the provider's return must match it before anything is sent or written.
   */
  readonly fence: string;
  readonly manifest: ConnectorManifestLike;
}

/**
 * Injectable interface for all provider-side operations. Tests supply a
 * deterministic implementation; production deployments wire real HTTP calls.
 */
export interface ProviderAuthExchanger {
  /**
   * Exchange an authorization code for provider tokens.
   * Returns `null` on failure (bad code, expired code, provider error).
   * MUST NOT return tokens to callers — only return a success/failure signal for
   * store wiring; the tokens are passed immediately to `runInventoryOrTest`.
   */
  exchangeCode: (args: {
    connectorId: string;
    code: string;
    release: ProviderSignInRelease;
    redirectUri: string;
    state: string;
  }) => Promise<ProviderAuthTokens | null> | ProviderAuthTokens | null;
  /**
   * Build the provider authorization URL and any accompanying state that needs
   * to survive the round-trip (PKCE, nonce, etc.).
   * Called during the initiate step. MUST NOT perform network I/O in test doubles.
   */
  initiateAuthorization: (args: {
    connectorId: string;
    release: ProviderSignInRelease;
    redirectUri: string;
    state: string;
  }) => Promise<ProviderAuthInitiateResult> | ProviderAuthInitiateResult;

  /**
   * Run an account inventory or connection test using the fresh tokens.
   * Returns one or more accounts on success; throws or returns empty array on
   * failure. The tokens are consumed here and MUST NOT be persisted by this call.
   */
  runInventoryOrTest: (args: {
    connectorId: string;
    release: ProviderSignInRelease;
    tokens: ProviderAuthTokens;
  }) => Promise<ProviderAccount[]> | ProviderAccount[];

  /**
   * Seal and persist provider tokens for exactly one connection.
   * The plaintext tokens MUST NOT appear in any response or audit event.
   * Callers pass the tokens once; after this call returns the tokens are
   * considered consumed (the exchanger is responsible for encrypted storage).
   *
   * `sourceBinding` is the SAME non-secret object `runInventoryOrTest`
   * returned on the matching `ProviderAccount` for this connection, passed
   * back within the same request (never persisted or looked up by a global
   * map) so an exchanger that needs data from its own inventory step (e.g. a
   * resource-group inventory in a token bundle) can read it here without
   * keeping any request-spanning state of its own.
   */
  storeTokens: (args: {
    connectorId: string;
    release: ProviderSignInRelease;
    connectorInstanceId: string;
    ownerSubjectId: string;
    tokens: ProviderAuthTokens;
    now: string;
    sourceBinding?: Record<string, unknown> | null;
  }) => Promise<void> | void;
}

// ---------------------------------------------------------------------------
// Pending-auth state store (in-process, short-lived)
// ---------------------------------------------------------------------------

export interface PendingAuthEntry {
  readonly connectorId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly ownerSubjectId: string;
  /**
   * Hash of the owner session that started this sign-in, or null when the install has no sign-in (owner auth off).
   * The provider's redirect carries the `state` token and nothing else that names a person, so a link opened by
   * someone else would otherwise finish under the person who started it. The callback needs the same session.
   */
  readonly ownerSessionIdHash: string | null;
  /**
   * The provider's authorization code, when the provider's return came from a browser with no session (the system
   * browser a desktop app opens). It is not exchanged until the session that started the sign-in claims it.
   */
  readonly heldCode?: string | null;
  /**
   * SHA-256 of the one-time secret handed to the desktop app through its deep link when the return was held. When
   * set, only a claim that presents the secret takes the code.
   */
  readonly claimSecretHash?: string | null;
  /**
   * Set when the provider's return was refused only because remote access is on (it came from this device, but
   * with a relay or LAN-wide bind nothing can be proven to). The claim reports it, so the app can say why.
   */
  readonly refusedForRemoteAccess?: boolean;
  /**
   * The exact `redirect_uri` sent to the provider's authorization endpoint
   * in `initiateAuthorization`. The callback recomputes a redirect_uri from
   * its own request (`buildCallbackRedirectUri`) and must match this stored
   * value before the code is exchanged — an OAuth code is only valid for the
   * redirect_uri it was issued against, so a mismatch here means either a
   * misconfigured/rotated callback base URL or a forged callback request,
   * and either way the exchange must not proceed with a different URI than
   * what the owner actually authorized.
   */
  readonly redirectUri: string;
  /** `ProviderSignInRelease.fence` at start; the provider's return must present the same release and settings. */
  readonly releaseFence: string;
}

export interface PendingAuthStore {
  delete: (stateToken: string) => void;
  get: (stateToken: string) => PendingAuthEntry | null;
  put: (stateToken: string, entry: PendingAuthEntry) => void;
  /**
   * Marks a sign-in whose return was refused because remote access is on, only if it is still waiting and nothing
   * is held for it: a claim that finished in between must not find it again.
   */
  markRefusedForRemoteAccess: (stateToken: string) => void;
  /**
   * Whether this session has an unexpired sign-in of this connector whose return was refused because remote access
   * is on. Answers once: the mark is cleared, so the reason is shown once and not on every later look.
   */
  takeRefusedForRemoteAccess: (match: {
    connectorId: string;
    now: string;
    ownerSessionIdHash: string | null;
  }) => boolean;
  /**
   * Removes and returns the unexpired sign-in of this connector, started by this session, whose return is waiting
   * to be claimed. The read and the removal are one step, so two claims never finish the same sign-in.
   */
  takeHeld: (match: {
    claimSecret?: string | null;
    connectorId: string;
    now: string;
    ownerSessionIdHash: string | null;
  }) => { entry: PendingAuthEntry; stateToken: string } | null;
  /**
   * Whether the newest unexpired sign-in of this connector that this session started came back, but its secret has
   * not reached the app. It takes nothing: the link can still finish the sign-in. A newer attempt hides an older one.
   */
  waitsForSecret: (match: { connectorId: string; now: string; ownerSessionIdHash: string | null }) => boolean;
}

export function hashClaimSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

/** A sign-in held with a secret is taken only by a claim that presents it; one held without is taken by the session. */
function claimSecretMatches(storedHash: string | null | undefined, presented: string | null | undefined): boolean {
  if (!storedHash) {
    return true;
  }
  if (!presented) {
    return false;
  }
  const a = Buffer.from(storedHash, "hex");
  const b = Buffer.from(hashClaimSecret(presented), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Default in-process pending-auth store backed by a plain Map. */
export function createInProcessPendingAuthStore(): PendingAuthStore {
  const map = new Map<string, PendingAuthEntry>();
  return {
    delete(stateToken) {
      map.delete(stateToken);
    },
    get(stateToken) {
      return map.get(stateToken) ?? null;
    },
    put(stateToken, entry) {
      map.set(stateToken, entry);
    },
    markRefusedForRemoteAccess(stateToken) {
      const current = map.get(stateToken);
      if (current && !current.heldCode) {
        map.set(stateToken, { ...current, refusedForRemoteAccess: true });
      }
    },
    takeRefusedForRemoteAccess({ connectorId, now, ownerSessionIdHash }) {
      let taken = false;
      for (const [stateToken, entry] of map) {
        if (
          entry.refusedForRemoteAccess &&
          entry.connectorId === connectorId &&
          entry.ownerSessionIdHash === ownerSessionIdHash &&
          entry.expiresAt >= now
        ) {
          map.set(stateToken, { ...entry, refusedForRemoteAccess: false });
          taken = true;
        }
      }
      return taken;
    },
    takeHeld({ claimSecret, connectorId, now, ownerSessionIdHash }) {
      for (const [stateToken, entry] of map) {
        if (
          entry.heldCode &&
          entry.connectorId === connectorId &&
          entry.ownerSessionIdHash === ownerSessionIdHash &&
          entry.expiresAt >= now &&
          claimSecretMatches(entry.claimSecretHash, claimSecret)
        ) {
          map.delete(stateToken);
          return { entry, stateToken };
        }
      }
      return null;
    },
    waitsForSecret({ connectorId, now, ownerSessionIdHash }) {
      const newest = [...map.values()]
        .filter(
          (entry) =>
            entry.connectorId === connectorId &&
            entry.ownerSessionIdHash === ownerSessionIdHash &&
            entry.expiresAt >= now
        )
        .at(-1);
      return Boolean(newest?.heldCode && newest.claimSecretHash);
    },
  };
}

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

interface RouteRequest {
  readonly body?: unknown;
  ownerSession?: { readonly sub?: string | null } | null;
  readonly params: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string | string[] | undefined>>;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
  redirect: (url: string) => void;
  send: (body: string) => unknown;
  setHeader: (name: string, value: string) => void;
  status: (code: number) => RouteResponse;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
}

interface TraceContext {
  readonly request_id: string;
  readonly scenario_id: string;
  readonly trace_id: string;
}

interface ConnectorInstance {
  readonly connectorId: string;
  readonly connectorInstanceId: string;
  readonly displayName?: string | null;
  readonly status: string;
}

interface ConnectorInstanceStore {
  getByBinding: (binding: {
    connectorId: string;
    ownerSubjectId: string;
    sourceBindingKey: string;
    sourceKind: string;
  }) => Promise<ConnectorInstance | null> | ConnectorInstance | null;
  upsert: (record: {
    ownerSubjectId: string;
    connectorId: string;
    displayName: string;
    status: string;
    sourceKind: string;
    sourceBindingKey: string;
    sourceBinding: Record<string, unknown>;
    createdAt: string;
    updatedAt: string;
  }) => Promise<ConnectorInstance> | ConnectorInstance;
}

interface ConnectorManifestLike {
  readonly capabilities?: {
    readonly auth?: {
      readonly kind?: string | null;
      readonly mode?: string | null;
      readonly type?: string | null;
      readonly deployment_config?: readonly string[] | null;
    } | null;
  } | null;
  readonly connector_id?: string | null;
  readonly connector_key?: string | null;
  readonly display_name?: string | null;
  readonly name?: string | null;
  readonly runtime_requirements?: {
    readonly bindings?: Readonly<Record<string, unknown>> | null;
  } | null;
  readonly setup?: {
    readonly modality?: string | null;
    readonly deployment_config?: readonly string[] | null;
  } | null;
}

// ---------------------------------------------------------------------------
// Mount context
// ---------------------------------------------------------------------------

export interface MountRefProviderAuthContext {
  canonicalConnectorKey: (value: string | null | undefined) => string | null;
  configuredProviderAuthConnectorKeys?: readonly string[];
  /** The connection store a sign-in writes through; a connection it activates takes `release`'s default schedule. */
  createRequestConnectorInstanceStore: (release: ProviderSignInRelease) => ConnectorInstanceStore;
  createTraceContext: (input?: { scenarioId?: string }) => TraceContext;
  emitSpineEvent: (event: Record<string, unknown>) => Promise<unknown>;
  ensureRequestId: (res: RouteResponse) => string;
  exchanger: ProviderAuthExchanger;
  // Generates a cryptographically random state token. Prefix is "pas" (provider auth state).
  generateReferenceSecret: (prefix: string, bytes?: number) => string;
  generateSpineId: (prefix: string) => string;
  /** Hash of the signed-in owner session on this request; null when there is none. */
  getOwnerSessionIdHash: (req: unknown) => Promise<string | null>;
  getOwnerSubjectId: (req: unknown) => string;
  handleError: (res: unknown, err: unknown) => void;
  now?: () => string;
  pdppError: PdppErrorFn;
  pendingAuthStore: PendingAuthStore;
  /**
   * True only for a request proven to come from the device the server runs on: a loopback connection whose headers
   * (Host, forwarded hosts and client addresses, the console's remote-request marker) all say so, and only while no
   * relay may be carrying remote callers in. The same answer every owner gate asks when the install has no password.
   */
  requestIsFromThisDevice: (req: unknown) => boolean;
  /** Whether the install has a configured public address (AS_PUBLIC_URL, a tunnel or a relay's), never from a request. */
  publicAddressConfigured: () => boolean;
  /**
   * True when the desktop app runs this server. Its provider sign-in finishes in the system browser, which holds no
   * session, and the app takes the result through its deep link (see `holdCode`).
   */
  desktopAppRunsServer: () => boolean;
  /** Whether remote access is on right now, from the owner's saved setting and the public address, never from a request. */
  remoteAccessIsOn: () => Promise<boolean>;
  requireOwnerSession: MiddlewareHandler;
  resolveCallbackBaseUrl: (req: unknown) => string;
  /**
   * True when the request itself carries an `x-forwarded-host` header (from
   * a peer the reachability contract trusts to set it). Distinguishes an
   * explicit, possibly-conflicting origin claim from a request that simply
   * has none — a trusted proxy is not guaranteed to attach the same
   * forwarding headers to every hop of a flow (e.g. it forwards them on the
   * initial page load but not the OAuth callback redirect), so the absence
   * of the header is not evidence of tampering. Optional: defaults to
   * treating every request as carrying no forwarded-origin signal, which
   * preserves prior behavior for callers that don't wire it up.
   */
  hasForwardedOriginSignal?: (req: unknown) => boolean;
  /**
   * The connector's release and app settings for a sign-in. Null for a connector that is not registered;
   * throws `provider_auth_release_required` (409) for one that is registered but has no release. Readiness, the
   * provider calls and the token store all read the object it returns.
   */
  resolveSignInRelease: (connectorId: string) => Promise<ProviderSignInRelease | null>;
  setReferenceTraceId: (res: RouteResponse, traceId: string) => void;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PENDING_AUTH_TTL_SECONDS = 10 * 60; // 10 minutes

function buildAuditTrace(ctx: MountRefProviderAuthContext, res: RouteResponse): TraceContext {
  const trace = ctx.createTraceContext();
  const requestId = ctx.ensureRequestId(res);
  ctx.setReferenceTraceId(res, trace.trace_id);
  return {
    request_id: requestId,
    scenario_id: trace.scenario_id,
    trace_id: trace.trace_id,
  };
}

function errWithCode(code: string): { code: string } {
  return { code };
}

function stripTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function providerErrorCode(err: unknown, fallback: string): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.trim() ? code.trim() : fallback;
}

function providerErrorStatus(err: unknown, fallback: number): number {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 600 ? status : fallback;
}

function providerErrorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message : fallback;
}

function buildProviderAccountSourceBinding(account: ProviderAccount): Record<string, unknown> {
  const extra =
    account.sourceBinding && typeof account.sourceBinding === "object" && !Array.isArray(account.sourceBinding)
      ? account.sourceBinding
      : {};
  return {
    ...extra,
    account_id: account.accountId,
    kind: "provider_auth_account",
  };
}

function buildCallbackRedirectUri(ctx: MountRefProviderAuthContext, req: unknown): string {
  return `${stripTrailingSlash(ctx.resolveCallbackBaseUrl(req))}/_ref/provider-auth/callback`;
}

async function activateConnectorInstanceForAccount(
  store: ConnectorInstanceStore,
  exchanger: ProviderAuthExchanger,
  args: {
    ownerSubjectId: string;
    connectorId: string;
    account: ProviderAccount;
    release: ProviderSignInRelease;
    tokens: ProviderAuthTokens;
    now: string;
  }
): Promise<ConnectorInstance> {
  const { ownerSubjectId, connectorId, account, release, tokens, now } = args;
  const sourceBindingKey = account.accountId;
  const displayName = account.displayLabel ?? account.accountId;
  const sourceBinding = buildProviderAccountSourceBinding(account);
  const sharedRecord = {
    connectorId,
    createdAt: now,
    displayName,
    ownerSubjectId,
    sourceBinding,
    sourceBindingKey,
    sourceKind: "account",
    updatedAt: now,
  };
  const storeTokensFor = (connectorInstanceId: string) =>
    exchanger.storeTokens({ connectorId, connectorInstanceId, now, ownerSubjectId, release, sourceBinding, tokens });
  const existing = await store.getByBinding({ connectorId, ownerSubjectId, sourceBindingKey, sourceKind: "account" });
  if (existing?.status === "active") {
    // Reconnect. The connection stays active throughout, and the token write is its last write: the account's
    // name and details are refreshed first (the same account, so harmless on their own), then the new tokens
    // replace the old ones in one write. If the app stops or the write fails before it, the connection keeps
    // its working tokens and the sign-in reports that it failed.
    const refreshed = await store.upsert({ ...sharedRecord, status: "active" });
    await storeTokensFor(refreshed.connectorInstanceId);
    return refreshed;
  }
  if (existing && existing.status !== "draft") {
    // Paused, or disconnected. The new tokens are saved first and only then is it switched on, so a save that fails
    // leaves the connection as it was, with its records and its status, and the person can sign in again.
    await storeTokensFor(existing.connectorInstanceId);
    return store.upsert({ ...sharedRecord, status: "active" });
  }
  // A new connection is written as a draft first, so the tokens have a connection to belong to, then activated.
  // Stopped between the token write and activation, it is a draft that no page lists and nothing runs; the next
  // sign-in for this account writes the same draft again and activates it.
  const draft = await store.upsert({ ...sharedRecord, status: "draft" });
  await storeTokensFor(draft.connectorInstanceId);
  return store.upsert({ ...sharedRecord, status: "active" });
}

async function emitInitiateAudit(
  ctx: MountRefProviderAuthContext,
  req: RouteRequest,
  res: RouteResponse,
  args: {
    connectorId?: string | null;
    error?: unknown;
    outcome: "succeeded" | "failed";
    ownerSubjectId?: string | null;
  }
): Promise<void> {
  const trace = buildAuditTrace(ctx, res);
  const ownerSubjectId = args.ownerSubjectId ?? req.ownerSession?.sub ?? null;
  const code = (args.error as { code?: unknown } | null)?.code;
  await ctx.emitSpineEvent({
    actor_id: ownerSubjectId ?? "owner_session",
    actor_type: "owner_session",
    data: {
      connector_id: args.connectorId ?? null,
      operation: "initiate_provider_auth",
      outcome: args.outcome,
      ...(args.error
        ? {
            error: {
              code: typeof code === "string" ? code : "api_error",
            },
          }
        : {}),
    },
    event_type: "owner.connection.provider_auth.initiate",
    object_id: args.connectorId ?? "unknown_connector",
    object_type: "connection",
    request_id: trace.request_id,
    scenario_id: trace.scenario_id,
    status: args.outcome,
    subject_id: ownerSubjectId,
    subject_type: "subject",
    trace_id: trace.trace_id,
  });
}

async function emitCallbackAudit(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  args: {
    connectorId?: string | null;
    connectionId?: string | null;
    accountIds?: readonly string[] | null;
    error?: unknown;
    outcome: "succeeded" | "failed";
    ownerSubjectId?: string | null;
    failureReason?: string | null;
  }
): Promise<void> {
  const trace = buildAuditTrace(ctx, res);
  const code = (args.error as { code?: unknown } | null)?.code;
  await ctx.emitSpineEvent({
    actor_id: args.ownerSubjectId ?? "provider_callback",
    actor_type: "provider_callback",
    data: {
      // Number of accounts created, never IDs/emails — no PII in audit events
      account_count: args.accountIds?.length ?? null,
      connection_id: args.connectionId ?? null,
      connector_id: args.connectorId ?? null,
      failure_reason: args.failureReason ?? null,
      operation: "provider_auth_callback",
      outcome: args.outcome,
      ...(args.error
        ? {
            error: {
              code: typeof code === "string" ? code : "api_error",
            },
          }
        : {}),
    },
    event_type: "owner.connection.provider_auth.callback",
    object_id: args.connectionId ?? args.connectorId ?? "unknown_connection",
    object_type: "connection",
    request_id: trace.request_id,
    scenario_id: trace.scenario_id,
    status: args.outcome,
    subject_id: args.ownerSubjectId ?? null,
    subject_type: "subject",
    trace_id: trace.trace_id,
  });
}

// ---------------------------------------------------------------------------
// POST /_ref/connectors/:connectorId/provider-auth-initiate
// ---------------------------------------------------------------------------

export function mountRefProviderAuthInitiate(app: AppLike, ctx: MountRefProviderAuthContext): void {
  app.post(
    "/_ref/connectors/:connectorId/provider-auth-initiate",
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse) => {
      const rawConnectorId = decodeURIComponent(req.params.connectorId as string);
      const connectorId = ctx.canonicalConnectorKey(rawConnectorId) ?? rawConnectorId;
      let ownerSubjectId: string | null = null;
      try {
        ownerSubjectId = ctx.getOwnerSubjectId(req);

        // Resolve the release — 404 for unknown connectors, 409 for a registered one with no release.
        const release = await ctx.resolveSignInRelease(connectorId);
        if (!release) {
          await emitInitiateAudit(ctx, req, res, {
            connectorId,
            error: errWithCode("not_found"),
            outcome: "failed",
            ownerSubjectId,
          });
          ctx.pdppError(res, 404, "not_found", `Connector '${connectorId}' is not registered.`);
          return;
        }

        // Check setup plan: must be provider_authorization with deployment ready.
        const setupPlanArgs: {
          connectorKey: string;
          configuredProviderAuthConnectorKeys?: readonly string[];
          deploymentEnv?: Readonly<Record<string, string | undefined>>;
          manifest: ConnectorManifestLike;
          proofProvenance: ProofProvenance;
        } = {
          connectorKey: connectorId,
          deploymentEnv: release.deploymentEnv,
          manifest: release.manifest,
          // The release is a verified catalog install or the developer copy the owner chose.
          proofProvenance: "registered_catalog",
        };
        if (ctx.configuredProviderAuthConnectorKeys) {
          setupPlanArgs.configuredProviderAuthConnectorKeys = ctx.configuredProviderAuthConnectorKeys;
        }
        const plan = buildConnectionSetupPlan(setupPlanArgs);

        if (plan.setupModality !== "provider_authorization") {
          await emitInitiateAudit(ctx, req, res, {
            connectorId,
            error: errWithCode("provider_auth_not_applicable"),
            outcome: "failed",
            ownerSubjectId,
          });
          ctx.pdppError(
            res,
            409,
            "provider_auth_not_applicable",
            `Connector '${connectorId}' does not use provider authorization (setup modality: ${plan.setupModality}).`
          );
          return;
        }

        if (plan.deploymentReadiness.state === "needs_config") {
          await emitInitiateAudit(ctx, req, res, {
            connectorId,
            error: errWithCode("provider_app_deployment_config_missing"),
            outcome: "failed",
            ownerSubjectId,
          });
          ctx.pdppError(
            res,
            503,
            "provider_app_deployment_config_missing",
            plan.deploymentReadiness.guidance ??
              `Provider application deployment config is missing for connector '${connectorId}'.`
          );
          return;
        }

        // Mint a cryptographically random state token bound to this owner session.
        const stateToken = ctx.generateReferenceSecret("pas", 24);
        const now = ctx.now ? ctx.now() : new Date().toISOString();
        const expiresAt = new Date(Date.parse(now) + PENDING_AUTH_TTL_SECONDS * 1000).toISOString();
        const redirectUri = buildCallbackRedirectUri(ctx, req);

        ctx.pendingAuthStore.put(stateToken, {
          connectorId,
          createdAt: now,
          expiresAt,
          ownerSessionIdHash: await ctx.getOwnerSessionIdHash(req),
          ownerSubjectId,
          redirectUri,
          releaseFence: release.fence,
        });

        const initResult = await ctx.exchanger.initiateAuthorization({
          connectorId,
          redirectUri,
          release,
          state: stateToken,
        });

        await emitInitiateAudit(ctx, req, res, {
          connectorId,
          outcome: "succeeded",
          ownerSubjectId,
        });

        res.status(201).json({
          connector_id: connectorId,
          next_step: {
            authorization_url: initResult.authorizationUrl,
            expires_at: expiresAt,
            kind: "open_provider_auth",
            reason:
              "Open the authorization_url in a browser to authorize the provider account. " +
              "The callback will complete setup and activate the connection after authorization " +
              "and account inventory succeed.",
            redirect_uri: redirectUri,
          },
          object: "provider_auth_initiate",
          setup_modality: plan.setupModality,
        });
      } catch (err) {
        await emitInitiateAudit(ctx, req, res, {
          connectorId,
          error: err,
          outcome: "failed",
          ownerSubjectId,
        });
        ctx.handleError(res, err);
      }
    }
  );
}

// ---------------------------------------------------------------------------
// GET /_ref/provider-auth/callback — helpers
// ---------------------------------------------------------------------------

interface CallbackParams {
  code: string | null;
  providerError: string | null;
  stateToken: string | null;
}

function parseCallbackQueryParams(req: RouteRequest): CallbackParams {
  const query = req.query ?? {};
  return {
    code: typeof query.code === "string" ? query.code.trim() : null,
    providerError: typeof query.error === "string" ? query.error.trim() : null,
    stateToken: typeof query.state === "string" ? query.state.trim() : null,
  };
}

async function rejectWithProviderError(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  params: CallbackParams,
  pending: PendingAuthEntry | null,
  keepState = false
): Promise<"rejected"> {
  if (params.stateToken && pending && !keepState) {
    ctx.pendingAuthStore.delete(params.stateToken);
  }
  await emitCallbackAudit(ctx, res, {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    connectorId: pending?.connectorId ?? null,
    error: errWithCode("provider_auth_denied"),
    failureReason: "provider_error",
    outcome: "failed",
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    ownerSubjectId: pending?.ownerSubjectId ?? null,
  });
  ctx.pdppError(res, 400, "provider_auth_denied", `Provider returned an error: ${params.providerError}.`);
  return "rejected";
}

async function rejectWithStateInvalid(ctx: MountRefProviderAuthContext, res: RouteResponse): Promise<"rejected"> {
  await emitCallbackAudit(ctx, res, {
    connectorId: null,
    error: errWithCode("provider_auth_state_invalid"),
    failureReason: "state_invalid_or_missing",
    outcome: "failed",
    ownerSubjectId: null,
  });
  ctx.pdppError(
    res,
    400,
    "provider_auth_state_invalid",
    "The provider authorization state is missing, invalid, or expired."
  );
  return "rejected";
}

/**
 * The provider's return cannot finish this sign-in: it came from another session, or from no session on a device
 * other than the one that started it. The state is kept: the session that started it can still finish, and this
 * request cannot cancel it. The words do not ask the person to pass the address on.
 */
async function rejectWithSessionMismatch(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  pending: PendingAuthEntry
): Promise<"rejected"> {
  await emitCallbackAudit(ctx, res, {
    connectorId: pending.connectorId,
    error: errWithCode("provider_auth_session_mismatch"),
    failureReason: "session_mismatch",
    outcome: "failed",
    ownerSubjectId: pending.ownerSubjectId,
  });
  ctx.pdppError(
    res,
    403,
    "provider_auth_session_mismatch",
    "This sign-in can only be finished in the DataConnect window that started it, so nothing was saved. Close this page and start connecting again from DataConnect."
  );
  return "rejected";
}

const REMOTE_ACCESS_REFUSAL =
  "DataConnect could not confirm this sign-in came from the window that started it, and nothing was saved. If you started it on this computer, turn off remote access in DataConnect Settings, connect the account, then turn remote access back on. Otherwise, finish it in the DataConnect window that started it.";

/**
 * The provider's return carries no session and is not proven to come from this device, while remote access is on in
 * any form (a relay, a tunnel or a LAN-wide bind). Nothing is held and the state is kept. The sign-in is marked, so
 * the window that started it can say the same thing the page does. The words are true for a return from elsewhere too.
 */
async function rejectForRemoteAccess(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  stateToken: string,
  pending: PendingAuthEntry
): Promise<"rejected"> {
  if (stateToken) {
    ctx.pendingAuthStore.markRefusedForRemoteAccess(stateToken);
  }
  await emitCallbackAudit(ctx, res, {
    connectorId: pending.connectorId,
    error: errWithCode("provider_auth_remote_access_on"),
    failureReason: "remote_access_on",
    outcome: "failed",
    ownerSubjectId: pending.ownerSubjectId,
  });
  ctx.pdppError(res, 403, "provider_auth_remote_access_on", REMOTE_ACCESS_REFUSAL);
  return "rejected";
}

/**
 * Whether a configured public address reaches this server from outside this device. The desktop always configures a
 * loopback address for its own console, which is not remote access; anything else (a hostname, a LAN or tunnel
 * address) is, and so is an address that cannot be read as loopback.
 */
export function addressIsOutsideThisDevice(address: string | null | undefined): boolean {
  const text = address?.trim();
  if (!text) {
    return false;
  }
  const host = URL.parse(text)?.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) {
    return true;
  }
  return !(host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host));
}

/**
 * How the request that carries the provider's return relates to the session that started the sign-in:
 * - `own`: it is that session (or the install has no sign-in at all);
 * - `absent`: it carries no session but comes from this device, as the system browser a desktop app opens does,
 *   and the install has no public address that a proxy on this device could be using;
 * - `handoff`: it carries no session, is not proven to come from this device, and the desktop app runs this server,
 *   so the return is held and the one-time secret goes to the app through its deep link, wherever the browser is;
 * - `remote_access`: it carries no session and is not proven to be this device's, while remote access is on in any
 *   form. It finishes nothing, and its refusal says why and what to do;
 * - `other`: anything else, which finishes nothing. That is another person's session, and also a return with no
 *   session from anywhere but this device: a person elsewhere cannot reach this device, so a link passed to
 *   them (who completes it in a browser with no session) cannot be held for the sender to claim.
 */
type SessionRelation = "absent" | "handoff" | "other" | "own" | "remote_access";

async function relateSession(
  ctx: MountRefProviderAuthContext,
  req: RouteRequest,
  pending: PendingAuthEntry | null
): Promise<SessionRelation> {
  const hash = pending ? await ctx.getOwnerSessionIdHash(req) : null;
  if (!pending || hash === pending.ownerSessionIdHash) {
    return "own";
  }
  return hash === null ? await relateWithoutSession(ctx, req) : "other";
}

async function relateWithoutSession(ctx: MountRefProviderAuthContext, req: RouteRequest): Promise<SessionRelation> {
  // A public address means a proxy may stand in front of this server, and one on this machine reaches it from a
  // loopback address with the client's own headers gone, so "from this device" proves nothing there. Hold nothing.
  if (!ctx.publicAddressConfigured() && ctx.requestIsFromThisDevice(req)) {
    return "absent";
  }
  // The app takes over only a return that would otherwise be refused: where the link does not open, the sign-ins
  // that finish without it still do.
  if (ctx.desktopAppRunsServer()) {
    return "handoff";
  }
  // Nothing is proven about where the request came from, and the message does not need it: while remote access is
  // on in any form, the refusal says so and says what to do.
  return (await ctx.remoteAccessIsOn()) ? "remote_access" : "other";
}

async function rejectWithStateExpired(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  stateToken: string,
  connectorId: string,
  ownerSubjectId: string
): Promise<"rejected"> {
  ctx.pendingAuthStore.delete(stateToken);
  await emitCallbackAudit(ctx, res, {
    connectorId,
    error: errWithCode("provider_auth_state_expired"),
    failureReason: "state_expired",
    outcome: "failed",
    ownerSubjectId,
  });
  ctx.pdppError(
    res,
    400,
    "provider_auth_state_expired",
    "The provider authorization state has expired. Restart the authorization flow."
  );
  return "rejected";
}

async function rejectWithRedirectUriMismatch(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  stateToken: string,
  connectorId: string,
  ownerSubjectId: string
): Promise<"rejected"> {
  ctx.pendingAuthStore.delete(stateToken);
  await emitCallbackAudit(ctx, res, {
    connectorId,
    error: errWithCode("provider_auth_redirect_uri_mismatch"),
    failureReason: "redirect_uri_mismatch",
    outcome: "failed",
    ownerSubjectId,
  });
  ctx.pdppError(
    res,
    400,
    "provider_auth_redirect_uri_mismatch",
    "The callback redirect_uri does not match the redirect_uri used to start this authorization. Restart the authorization flow."
  );
  return "rejected";
}

async function rejectWithCodeMissing(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  stateToken: string,
  connectorId: string,
  ownerSubjectId: string
): Promise<"rejected"> {
  ctx.pendingAuthStore.delete(stateToken);
  await emitCallbackAudit(ctx, res, {
    connectorId,
    error: errWithCode("provider_auth_code_missing"),
    failureReason: "code_missing",
    outcome: "failed",
    ownerSubjectId,
  });
  ctx.pdppError(res, 400, "provider_auth_code_missing", "Authorization code is missing from the callback.");
  return "rejected";
}

interface ValidatedCallbackState {
  code: string;
  connectorId: string;
  /** False when the provider's return carried no session: the code waits for the session that started the sign-in. */
  fromOwnSession: boolean;
  /** The return came from the system browser the desktop app opened, and goes back to the app by deep link. */
  handoff: boolean;
  now: string;
  ownerSubjectId: string;
  pending: PendingAuthEntry;
  stateToken: string;
}

async function validateCallbackStateAndCode(
  ctx: MountRefProviderAuthContext,
  req: RouteRequest,
  res: RouteResponse,
  params: CallbackParams,
  recomputedRedirectUri: string,
  hasForwardedOriginSignal: boolean
): Promise<ValidatedCallbackState | "rejected"> {
  const { stateToken, code, providerError } = params;
  const pending = stateToken ? ctx.pendingAuthStore.get(stateToken) : null;

  // Before anything reads or consumes the state: only the starting session, or a return with no session on this
  // same device, may touch this sign-in. The latter is checked like any other and then held (see `holdCode`).
  const relation = await relateSession(ctx, req, pending);
  if (pending && relation === "remote_access") {
    return rejectForRemoteAccess(ctx, res, params.stateToken ?? "", pending);
  }
  if (pending && relation === "other") {
    return rejectWithSessionMismatch(ctx, res, pending);
  }

  if (providerError) {
    // A refusal from a browser with no session that holds the state token must not cancel the sign-in.
    return rejectWithProviderError(ctx, res, params, pending, relation === "handoff");
  }

  if (!(stateToken && pending)) {
    return rejectWithStateInvalid(ctx, res);
  }

  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const connectorId = pending.connectorId;
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const ownerSubjectId = pending.ownerSubjectId;
  const now = ctx.now ? ctx.now() : new Date().toISOString();

  if (now > pending.expiresAt) {
    return rejectWithStateExpired(ctx, res, stateToken, connectorId, ownerSubjectId);
  }

  // The redirect_uri actually used for the code exchange is always the one
  // recorded at initiate (`pending.redirectUri`) -- it's a fixed OAuth
  // parameter, not something to recompute per callback request. The
  // recomputed value here is only a same-origin check on the callback
  // request itself: a proxy is not guaranteed to attach identical
  // x-forwarded-* headers to every hop of a flow (e.g. it forwards them on
  // the initial page load but not on the OAuth redirect a few seconds
  // later), so a callback that presents NO forwarded-origin claim carries no
  // evidence either way and must not be treated as a mismatch. Only an
  // explicit, conflicting origin claim on the callback request itself is
  // rejected.
  if (hasForwardedOriginSignal && pending.redirectUri !== recomputedRedirectUri) {
    return rejectWithRedirectUriMismatch(ctx, res, stateToken, connectorId, ownerSubjectId);
  }

  if (!code) {
    return rejectWithCodeMissing(ctx, res, stateToken, connectorId, ownerSubjectId);
  }

  return { code, connectorId, fromOwnSession: relation === "own", handoff: relation === "handoff", now, ownerSubjectId, pending, stateToken };
}

// The provider's return consumed this sign-in: each answer below says to start a new one.
const RELEASE_CHANGED_MESSAGE =
  "This connector or its app settings changed while you were signing in, so nothing was saved. Start connecting it again.";
const RELEASE_UNREADABLE_MESSAGE =
  "This connector or its app settings could not be read, so nothing was saved. Start connecting it again.";

/**
 * The release and app settings the provider's return continues with: those the sign-in started with, read again
 * now. The callback asks twice: when the provider returns, before any request to the provider, and again after
 * the provider's answers, just before the first connection write, with no request to the provider in between. A
 * sign-in whose connector was updated, whose chosen copy changed, or whose app settings changed since it started
 * is stopped, and nothing is written.
 */
async function resolveStartedRelease(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  validated: ValidatedCallbackState
): Promise<ProviderSignInRelease | "rejected"> {
  const { connectorId, ownerSubjectId, pending } = validated;
  let release: ProviderSignInRelease | null;
  try {
    release = await ctx.resolveSignInRelease(connectorId);
  } catch (err) {
    // No release any more (uninstalled), or one that now signs in elsewhere, says so in its own words; any other
    // failure, including an install that cannot be read or no longer verifies, is a read that did not complete, not
    // a change.
    const code = (err as { code?: unknown } | null)?.code;
    const refusal =
      code === "provider_auth_release_required"
        ? { code, message: (err as Error).message, reason: "release_required", status: 409 }
        : code === "provider_auth_settings_foreign"
          ? { code: "provider_auth_release_changed", message: RELEASE_CHANGED_MESSAGE, reason: "release_changed", status: 409 }
          : { code: "provider_auth_release_unreadable", message: RELEASE_UNREADABLE_MESSAGE, reason: "release_unreadable", status: 503 };
    await emitCallbackAudit(ctx, res, {
      connectorId,
      error: errWithCode(refusal.code),
      failureReason: refusal.reason,
      outcome: "failed",
      ownerSubjectId,
    });
    ctx.pdppError(res, refusal.status, refusal.code, refusal.message);
    return "rejected";
  }
  if (release && release.fence === pending.releaseFence) {
    return release;
  }
  await emitCallbackAudit(ctx, res, {
    connectorId,
    error: errWithCode("provider_auth_release_changed"),
    failureReason: "release_changed",
    outcome: "failed",
    ownerSubjectId,
  });
  ctx.pdppError(res, 409, "provider_auth_release_changed", RELEASE_CHANGED_MESSAGE);
  return "rejected";
}

async function exchangeCodeAndRunInventory(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  validated: ValidatedCallbackState,
  release: ProviderSignInRelease,
  redirectUri: string
): Promise<{ tokens: ProviderAuthTokens; accounts: ProviderAccount[] } | "rejected"> {
  const { stateToken, code, connectorId, ownerSubjectId } = validated;

  const tokens = await ctx.exchanger.exchangeCode({ code, connectorId, redirectUri, release, state: stateToken });

  if (!tokens) {
    await emitCallbackAudit(ctx, res, {
      connectorId,
      error: errWithCode("provider_auth_code_invalid"),
      failureReason: "code_exchange_failed",
      outcome: "failed",
      ownerSubjectId,
    });
    ctx.pdppError(
      res,
      400,
      "provider_auth_code_invalid",
      "Authorization code exchange failed. The code may be expired or invalid."
    );
    return "rejected";
  }

  let accounts: ProviderAccount[];
  try {
    accounts = await ctx.exchanger.runInventoryOrTest({ connectorId, release, tokens });
  } catch (inventoryErr) {
    const errCode = providerErrorCode(inventoryErr, "provider_auth_inventory_failed");
    await emitCallbackAudit(ctx, res, {
      connectorId,
      error: inventoryErr,
      failureReason: "inventory_test_failed",
      outcome: "failed",
      ownerSubjectId,
    });
    ctx.pdppError(
      res,
      providerErrorStatus(inventoryErr, 502),
      errCode,
      providerErrorMessage(
        inventoryErr,
        "Account inventory or connection test failed after authorization. No connection was activated."
      )
    );
    return "rejected";
  }

  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  if (!accounts || accounts.length === 0) {
    await emitCallbackAudit(ctx, res, {
      connectorId,
      error: errWithCode("provider_auth_no_accounts"),
      failureReason: "no_accounts_returned",
      outcome: "failed",
      ownerSubjectId,
    });
    ctx.pdppError(
      res,
      422,
      "provider_auth_no_accounts",
      "Account inventory returned no accounts. No connection was activated."
    );
    return "rejected";
  }

  return { accounts, tokens };
}

/**
 * Connects each account on its own: an account either finishes, or is left as it was before (a working connection
 * keeps its tokens; a new one stays an unlisted draft that the next sign-in finishes). One account's failure
 * does not undo or stop another's, and the answer says how many were connected.
 */
async function activateAllAccounts(
  ctx: MountRefProviderAuthContext,
  validated: ValidatedCallbackState,
  release: ProviderSignInRelease,
  tokens: ProviderAuthTokens,
  accounts: ProviderAccount[]
): Promise<{ activated: ConnectorInstance[]; failures: unknown[] }> {
  const store = ctx.createRequestConnectorInstanceStore(release);
  const activated: ConnectorInstance[] = [];
  const failures: unknown[] = [];
  for (const account of accounts) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: Work is intentionally sequential to preserve ordering and state transitions.
      const instance = await activateConnectorInstanceForAccount(store, ctx.exchanger, {
        account,
        connectorId: validated.connectorId,
        now: validated.now,
        ownerSubjectId: validated.ownerSubjectId,
        release,
        tokens,
      });
      activated.push(instance);
    } catch (err) {
      failures.push(err);
    }
  }
  return { activated, failures };
}

function accountsIncompleteMessage(connected: number, total: number): string {
  // "1 of 2 accounts was connected": the verb agrees with the connected count, the noun with the total.
  const ofTotal = `of ${countWords(total, { one: "account", other: "accounts" }, COUNT_LANGUAGE)}`;
  const connectedOfTotal = countWords(
    connected,
    { one: `${ofTotal} was connected`, other: `${ofTotal} were connected` },
    COUNT_LANGUAGE
  );
  return `${connectedOfTotal}; the rest could not be saved. Start connecting again to finish them.`;
}

// ---------------------------------------------------------------------------
// Finishing a sign-in: the provider's return (callback) or the starting session's claim
// ---------------------------------------------------------------------------

/**
 * Exchanges the code, runs inventory and connects each account to the person who started the sign-in. Answers
 * 201 with the connections, or the error that stopped it. The state is consumed first (replay protection).
 */
async function completeSignIn(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  validated: ValidatedCallbackState
): Promise<void> {
  const { connectorId, ownerSubjectId } = validated;
  ctx.pendingAuthStore.delete(validated.stateToken);

  // The code exchange always uses the redirect_uri recorded at initiate:
  // it's the value the provider actually authorized against, regardless
  // of what this callback request's own headers happen to recompute.
  const release = await resolveStartedRelease(ctx, res, validated);
  if (release === "rejected") {
    return;
  }
  const exchanged = await exchangeCodeAndRunInventory(ctx, res, validated, release, validated.pending.redirectUri);
  if (exchanged === "rejected") {
    return;
  }

  // The provider's answers took network time: confirm the release and settings again before writing.
  if ((await resolveStartedRelease(ctx, res, validated)) === "rejected") {
    return;
  }
  const { activated: activatedInstances, failures } = await activateAllAccounts(
    ctx,
    validated,
    release,
    exchanged.tokens,
    exchanged.accounts
  );
  if (failures.length > 0 && activatedInstances.length === 0) {
    throw failures[0];
  }
  if (failures.length > 0) {
    await emitCallbackAudit(ctx, res, {
      accountIds: activatedInstances.map((i) => i.connectorInstanceId),
      connectorId,
      error: failures[0],
      failureReason: "accounts_incomplete",
      outcome: "failed",
      ownerSubjectId,
    });
    ctx.pdppError(
      res,
      500,
      "provider_auth_accounts_incomplete",
      accountsIncompleteMessage(activatedInstances.length, exchanged.accounts.length)
    );
    return;
  }

  await emitCallbackAudit(ctx, res, {
    accountIds: activatedInstances.map((i) => i.connectorInstanceId),
    // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
    connectionId: activatedInstances[0]?.connectorInstanceId ?? null,
    connectorId,
    outcome: "succeeded",
    ownerSubjectId,
  });

  res.status(201).json({
    connections: activatedInstances.map((inst) => ({
      connection_id: inst.connectorInstanceId,
      connector_id: inst.connectorId,
      connector_instance_id: inst.connectorInstanceId,
      status: inst.status,
    })),
    connector_id: connectorId,
    next_step: {
      kind: "run_connection",
      reason: "Provider authorization completed and account inventory succeeded. The connection is now active.",
    },
    object: "provider_auth_callback",
  });
}

/** Audits and answers an error nothing above turned into its own answer. `pending` is the sign-in it happened in. */
async function failSignIn(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  err: unknown,
  pending: PendingAuthEntry | null,
  connectorId: string | null
): Promise<void> {
  await emitCallbackAudit(ctx, res, {
    connectorId: pending?.connectorId ?? connectorId,
    error: err,
    failureReason: "unexpected_error",
    outcome: "failed",
    ownerSubjectId: pending?.ownerSubjectId ?? null,
  });
  ctx.handleError(res, err);
}

const HELD_PAGE =
  "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Almost done</title></head>" +
  "<body><h1>Almost done</h1><p>Go back to DataConnect to finish connecting. You can close this page.</p></body></html>";

/** The scheme the desktop app registers for its deep links (RFC 8252 section 7.1). */
export const DEEP_LINK_SCHEME = "dataconnect";

/**
 * The page that hands the desktop app a one-time secret. It opens the deep link by itself and shows no address and
 * no "copy link" fallback: the link goes to the app on the computer that runs this browser. The button asks the
 * browser again, for a person who refused its question.
 */
function deepLinkPage(deepLink: string): string {
  const target = JSON.stringify(deepLink).replace(/</g, "\\u003c");
  return (
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Opening DataConnect</title></head>" +
    "<body><h1>Opening DataConnect</h1>" +
    "<p>If your browser asks, allow it to open DataConnect. If DataConnect does not open by itself, use this button.</p>" +
    '<p><button type="button" id="open">Open DataConnect</button></p>' +
    `<script>const open = () => window.location.replace(${target}); document.getElementById("open").addEventListener("click", open); open();</script></body></html>`
  );
}

/**
 * The provider's return carries no session. The code is kept with the sign-in and nothing is exchanged or connected:
 * only the session that started the sign-in can claim it, so the return can never attach to anyone else.
 *
 * Where the desktop app runs the server (`handoff`), the return came from the system browser the app opened, and
 * is held from wherever that browser is (remote access may be on). The claim also needs a one-time secret, which
 * goes to the app only through its deep link, so it reaches the computer the browser runs on. Otherwise the return
 * came from this device, and the starting session's claim is enough.
 */
async function holdCode(
  ctx: MountRefProviderAuthContext,
  res: RouteResponse,
  validated: ValidatedCallbackState
): Promise<void> {
  const secret = validated.handoff ? ctx.generateReferenceSecret("pcs", 32) : null;
  ctx.pendingAuthStore.put(validated.stateToken, {
    ...validated.pending,
    claimSecretHash: secret ? hashClaimSecret(secret) : null,
    heldCode: validated.code,
  });
  res.status(200);
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.send(
    secret
      ? deepLinkPage(
          `${DEEP_LINK_SCHEME}://provider-auth/claim?connector=${encodeURIComponent(validated.connectorId)}&secret=${encodeURIComponent(secret)}`
        )
      : HELD_PAGE
  );
}

const APP_NOT_OPENED =
  "Your browser has not opened DataConnect yet, so this account is not connected. In the browser, press Open DataConnect and allow it. If that does not work, turn off remote access in DataConnect Settings, connect the account, then turn remote access back on.";

// ---------------------------------------------------------------------------
// GET /_ref/provider-auth/callback
// ---------------------------------------------------------------------------

export function mountRefProviderAuthCallback(app: AppLike, ctx: MountRefProviderAuthContext): void {
  app.get("/_ref/provider-auth/callback", async (req: RouteRequest, res: RouteResponse) => {
    const params = parseCallbackQueryParams(req);
    // Read before the sign-in is consumed, so an error after that can still name whose it was.
    const pending = params.stateToken ? ctx.pendingAuthStore.get(params.stateToken) : null;
    try {
      const validated = await validateCallbackStateAndCode(
        ctx,
        req,
        res,
        params,
        buildCallbackRedirectUri(ctx, req),
        ctx.hasForwardedOriginSignal?.(req) ?? false
      );
      if (validated === "rejected") {
        return;
      }
      await (validated.fromOwnSession ? completeSignIn(ctx, res, validated) : holdCode(ctx, res, validated));
    } catch (err) {
      await failSignIn(ctx, res, err, pending, null);
    }
  });
}

// ---------------------------------------------------------------------------
// POST /_ref/connectors/:connectorId/provider-auth-claim
// ---------------------------------------------------------------------------

/** The one-time secret a claim presents (the desktop app's handoff), or null when it presents none. */
function presentedClaimSecret(req: RouteRequest): string | null {
  const presented = (req.body as { secret?: unknown } | null | undefined)?.secret;
  return typeof presented === "string" && presented.length > 0 ? presented : null;
}

/**
 * The session that started a sign-in finishes it when the provider's return reached the server through a browser
 * with no session (see `holdCode`). Answers 200 `claimed: false` when this session has nothing waiting, and
 * otherwise what the callback would have answered. It takes only a sign-in this session started, so it names no one.
 */
export function mountRefProviderAuthClaim(app: AppLike, ctx: MountRefProviderAuthContext): void {
  app.post(
    "/_ref/connectors/:connectorId/provider-auth-claim",
    ctx.requireOwnerSession,
    async (req: RouteRequest, res: RouteResponse) => {
      const rawConnectorId = decodeURIComponent(req.params.connectorId as string);
      const connectorId = ctx.canonicalConnectorKey(rawConnectorId) ?? rawConnectorId;
      let started: PendingAuthEntry | null = null;
      try {
        const now = ctx.now ? ctx.now() : new Date().toISOString();
        const ownerSessionIdHash = await ctx.getOwnerSessionIdHash(req);
        const secret = presentedClaimSecret(req);
        const held = ctx.pendingAuthStore.takeHeld({
          claimSecret: secret,
          connectorId,
          now,
          ownerSessionIdHash,
        });
        if (!held) {
          const marked = ctx.pendingAuthStore.takeRefusedForRemoteAccess({ connectorId, now, ownerSessionIdHash });
          const blocked = marked && (await ctx.remoteAccessIsOn());
          const waiting =
            !(blocked || secret) && ctx.pendingAuthStore.waitsForSecret({ connectorId, now, ownerSessionIdHash });
          res.status(200).json({
            claimed: false,
            connector_id: connectorId,
            ...(blocked ? { blocked: "remote_access_on", message: REMOTE_ACCESS_REFUSAL } : {}),
            ...(waiting ? { message: APP_NOT_OPENED, waiting: "app_not_opened" } : {}),
            object: "provider_auth_claim",
          });
          return;
        }
        const { entry, stateToken } = held;
        started = entry;
        await completeSignIn(ctx, res, {
          code: entry.heldCode ?? "",
          connectorId,
          fromOwnSession: true,
          handoff: false,
          now,
          ownerSubjectId: entry.ownerSubjectId,
          pending: entry,
          stateToken,
        });
      } catch (err) {
        await failSignIn(ctx, res, err, started, connectorId);
      }
    }
  );
}
