// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the AS consent route family.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family`.
//
// Covers:
//   GET  /consent              — render pending-grant consent page
//   POST /consent/approve      — approve a pending grant (HTML or JSON branch)
//   POST /consent/account      — record which account a request that names none is for
//   POST /consent/deny         — deny a pending grant
//   POST /consent/exchange     — redeem single-use consent exchange code
//
// Auth posture:
//   GET  /consent              — ownerAuth.requireOwnerSession
//   POST /consent/approve      — ownerAuth.requireOwnerSession + ownerAuth.requireCsrf
//   POST /consent/account      — ownerAuth.requireOwnerSession + ownerAuth.requireCsrf
//   POST /consent/deny         — ownerAuth.requireOwnerSession + ownerAuth.requireCsrf
//   POST /consent/exchange     — none (public, code is the credential)
//
// Rendering helpers (renderPendingConsentNotFoundHtml, renderPendingGrantConsentHtml,
// renderHostedDocument, etc.) live in `as-consent-ui-helpers.ts`. Operation
// semantics live in:
//   operations/as-consent-decision/index.ts
//   operations/as-consent-exchange/index.ts

import { approvalNeedsType } from "@pdpp/display";
import type {
  AsConsentDecisionDependencies,
  AsConsentDecisionPendingRow,
} from "../../operations/as-consent-decision/index.ts";
import { executeAsConsentDecision } from "../../operations/as-consent-decision/index.ts";
import { approvalNotConfirmed, isApprovalConfirmed } from "../approval-confirmation.ts";
import type { AsConsentExchangeConsumeResult } from "../../operations/as-consent-exchange/index.ts";
import { executeAsConsentExchange } from "../../operations/as-consent-exchange/index.ts";
import { isDamagedPendingRequestError, isOwnerOnlyRefusal, ownerRefusalReason, START_NARROWING_PARAM, type PendingConsentAccessOptions } from "../auth.ts";
import { buildAuthorizationResponseUrl } from "../authorization-response.ts";
import { applyCredentialResponseNoStoreHeaders } from "../credential-response-cache.ts";
import { resolveExactGrantExpiry } from "../hosted-mcp-grant-expiry.ts";
import { type PersonScope, ownPersonScope } from "../person-scope.ts";
import { type LifecycleRecoveryReview, lifecycleRecoveryReviewJson } from "../stores/lifecycle-recovery-review.ts";
import { ownDataOwner, type ReadAuthority } from "../read-authority.ts";
import type { PdppErrorFn, RouteArg } from "./_route-contract.ts";
import type { ConsentSourceName, ConsentSourceNameLookup, ConsentUiRenderer, PendingGrant } from "./as-consent-ui-helpers.ts";
import {
  consentDisplayAccounts,
  HOSTED_DENIAL_COPY,
  prefersHtmlErrorPage,
  renderHostedErrorPage,
  utcDayOf,
  renderPendingConsentNotFoundHtml,
  renderLifecycleRecoveryHtml,
  renderUnmetRequestHtml,
  renderPendingGrantConsentHtml,
  resolvePendingSourceNames,
} from "./as-consent-ui-helpers.ts";

// ─── Local structural types ───────────────────────────────────────────────────

interface RouteRequest {
  readonly readAuthority?: ReadAuthority;
  accepts: (types: string[]) => string | false;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, unknown>>;
  is: (mimeType: string) => boolean | null;
  readonly ownerAuth?: { subjectId?: string } | null;
  readonly query: Readonly<Record<string, unknown>>;
}

/** The posted body's type takes precedence over the requested response representation. */
export function isClientCall(req: Pick<RouteRequest, "is" | "accepts">): boolean {
  if (req.is("application/x-www-form-urlencoded") || req.is("multipart/form-data")) return false;
  return Boolean(req.is("application/json")) || req.accepts(["html", "json"]) === "json";
}

interface RouteResponse {
  readonly statusCode?: number;
  json: (body: unknown) => unknown;
  redirect: (status: number, url: string) => unknown;
  send: (body: unknown) => unknown;
  setHeader: (name: string, value: string) => unknown;
  status: (code: number) => RouteResponse;
}

type NextFn = () => void;
type MiddlewareFn = (req: RouteRequest, res: RouteResponse, next: NextFn) => void | Promise<void>;
type RouteHandler = (req: RouteRequest, res: RouteResponse) => Promise<unknown>;

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler | MiddlewareFn>[]) => AppLike;
  post: (path: string, ...args: RouteArg<RouteHandler | MiddlewareFn>[]) => AppLike;
}

// ─── ownerAuth surface used by this adapter ───────────────────────────────────

interface OwnerAuth {
  readonly csrfFieldName: string;
  ensureCsrfToken: (req: RouteRequest, res: RouteResponse) => string;
  requireCsrf: MiddlewareFn;
  requireOwnerSession: MiddlewareFn;
}

// ─── consentStore surface used by this adapter ────────────────────────────────

interface ConsentStore {
  approveGrant: (
    deviceCode: string,
    subjectId: string | undefined,
    opts: unknown
  ) => Promise<{
    grant: { grant_id: string; [k: string]: unknown };
    token: string;
    package?: boolean;
    package_id?: string;
  }>;
  choosePendingConsentAccount: (deviceCode: string, choice: { instanceIds: Record<string, string>; scope: PersonScope }) => Promise<void>;
  denyGrant: (deviceCode: string, opts: { scope: PersonScope }) => Promise<boolean>;
  getPendingConsentByDeviceCode: (
    deviceCode: string,
    opts?: {
      ai_training_consented?: unknown;
      approvedSourceIndexes?: number[];
      baseUrl?: string | null;
      confirmedApproveAll?: boolean;
      finalizeReview?: boolean;
      ownerExpiresAt?: string;
      personalScope?: PendingConsentAccessOptions & { scope: PersonScope };
      sourceNarrowing?: Record<number, SourceNarrowing>;
      subjectId?: string | null;
    }
  ) => Promise<PendingGrant | null>;
  parseRequestUri: (requestUri: string) => string | null;
}

// ─── agentConnectAttemptStore surface used by this adapter ────────────────────

interface AgentConnectAttemptStore {
  complete: (requestUri: string | null | undefined, result: unknown) => Promise<void>;
  fail: (requestUri: string | null | undefined, reason: string) => Promise<void>;
}

// ─── Context injected by the composition root ─────────────────────────────────

/** Where a denied OAuth request returns the person to its app. */
interface DeniedOAuthResponse {
  issuer: string | null;
  redirectUri: string;
  state: string | null;
}

export interface MountAsConsentContext {
  agentConnectAttemptStore: AgentConnectAttemptStore;
  buildPendingConsentRequestUri: (deviceCode: string) => string;
  canDeclinePendingConsent: (deviceCode: string, scope: PersonScope) => Promise<boolean>;
  canReadPendingConsent: (deviceCode: string, scope: PersonScope, opts: PendingConsentAccessOptions) => Promise<boolean>;
  getPersonalPendingConsent: (selector: { approvalId: string } | { deviceCode: string }, scope: PersonScope, opts: PendingConsentAccessOptions) => Promise<AsConsentDecisionPendingRow | null>;
  consentStore: ConsentStore;
  requireReadAuthority: MiddlewareFn;
  consentUi: ConsentUiRenderer;
  consumeConsentExchangeCode: (
    code: string,
    proof?: string | null | undefined
  ) => Promise<AsConsentExchangeConsumeResult> | AsConsentExchangeConsumeResult;
  createConsentExchangeCode: (opts: {
    grantId: string;
    token: string;
    grant: Record<string, unknown>;
    recoveryProof?: string;
  }) => Promise<string> | string;
  handleError: (res: unknown, err: unknown) => void;
  issueOAuthAuthorizationCodeForDeviceCode: (
    deviceCode: string | null,
    opts: { grantId: string; token: string }
  ) => Promise<{ redirect_uri: string; code: string; issuer?: string | null; state?: string | null } | null>;
  issueOAuthAuthorizationCodeForPackageDeviceCode: (
    deviceCode: string | null,
    opts: { packageId: string; token: string }
  ) => Promise<{ redirect_uri: string; code: string; issuer?: string | null; state?: string | null } | null>;
  /** An app's request to look up grants it already received: its review and its one approval. */
  lifecycleRecovery?: {
    approve: (
      deviceCode: string,
      scope: PersonScope
    ) => Promise<
      { kind: "device" } | { code: string; issuer: string | null; kind: "redirect"; redirectUri: string; state: string | null } | null
    >;
    read: (
      deviceCode: string,
      scope: PersonScope
    ) => Promise<{ review: LifecycleRecoveryReview | undefined; userCode: string | null } | null>;
  };
  ownerAuth: OwnerAuth;
  pdppError: PdppErrorFn;
  providerName: string;
  readDeniedOAuthResponse?: (deviceCode: string, scope: PersonScope) => Promise<DeniedOAuthResponse | null>;
  resolveBaseUrl: (req: RouteRequest) => string;
  resolveSourceName?: ConsentSourceNameLookup;
  resolveReturnHost?: (clientId: string, deviceCode: string | null) => Promise<string | null>;
  /**
   * The RFC 9207 `iss` for authorization responses on this request. Must be
   * the same value `/.well-known/oauth-authorization-server` reports as
   * `issuer` for the request.
   */
  resolveIssuer: (req: RouteRequest) => string;
  setReferenceTraceId: (res: unknown, traceId: string) => void;
}

/** The same words whether the named account is another person's or nobody's. */
const ACCOUNT_NOT_YOURS_REASON = "It asks for data from an account you don't have here.";

/**
 * A failed answer to the approval form is read by the person who pressed the button, so a browser gets the hosted error
 * page in place of the JSON error. A caller that does not name `text/html` keeps the JSON (`prefersHtmlErrorPage`).
 */
function showFormErrorsAsPage(ctx: MountAsConsentContext, req: RouteRequest, res: RouteResponse): void {
  if (!prefersHtmlErrorPage(req.headers?.accept) || isClientCall(req)) {
    return;
  }
  const json = res.json.bind(res);
  res.json = (body) => {
    const status = res.statusCode ?? 200;
    if (status < 400) {
      return json(body);
    }
    // After a server failure the answer may already be saved, so only that page does not say that nothing was shared.
    const mayBeSaved = status >= 500;
    const refused = (body as { error?: { code?: unknown } } | null)?.error?.code === "access_denied" ? "sources_changed" : FORM_ERROR_PAGES[status];
    const code = mayBeSaved ? "interrupted" : (refused ?? "server_error");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(renderHostedErrorPage({ code, providerName: ctx.providerName, ui: ctx.consentUi, ...(mayBeSaved ? {} : { refusedStatus: status }) }));
  };
}

const FORM_ERROR_PAGES: Readonly<Record<number, string>> = { 404: "expired_link", 409: "stale_review", 410: "expired_link" };

/** Said for every request that names a permission this owner did not give this app; never says which one. */
const RECOVERY_UNMET_REASON =
  "This app asked to look up permissions that were not all given to it by this account, so this can't be approved.";

function sendRecoveryRefusal(res: RouteResponse): void {
  res.status(400).json({ error: "invalid_authorization_details", error_description: RECOVERY_UNMET_REASON });
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

async function renderApproveHtml(
  ctx: MountAsConsentContext,
  grant: { grant_id: string; [k: string]: unknown },
  token: string
): Promise<string> {
  const exchangeCode = await ctx.createConsentExchangeCode({ grant, grantId: grant.grant_id, token });
  return ctx.consentUi.renderHostedDocument({
    body: [
      ctx.consentUi.renderPageIntro({
        title: "Access approved",
      }),
      ctx.consentUi.renderSurface({
        children: ctx.consentUi.renderResultState({
          body: "Access is ready; you can close this page and go back to the app, or stop this app reading your data later in DataConnect.",
          title: "",
          tone: "neutral",
        }),
        surface: "human",
      }),
      ctx.consentUi.renderSurface({
        ariaLabel: "Technical grant details",
        children: `<details class="hosted-ui-details"><summary>Details</summary>${ctx.consentUi.renderKeyValueList([
          { html: `<code>${ctx.consentUi.escapeHtml(grant.grant_id)}</code>`, label: "Grant ID" },
          {
            html: `<code>${ctx.consentUi.escapeHtml(exchangeCode)}</code>`,
            label: "Consent exchange code",
          },
          { html: "<code>POST /consent/exchange</code>", label: "Redeem at" },
        ])}</details>`,
        surface: "protocol",
      }),
    ].join("\n"),
    consoleStyle: true,
    providerName: ctx.providerName,
    title: "Access approved",
  });
}

async function renderPackageApproveHtml(
  ctx: MountAsConsentContext,
  grant: { grant_id: string; child_grants?: Array<{ grant_id?: string }>; [k: string]: unknown },
  packageId: string,
  token: string
): Promise<string> {
  const childGrants = Array.isArray(grant.child_grants) ? grant.child_grants : [];
  const exchangeCode = await ctx.createConsentExchangeCode({ grant, grantId: packageId, token });
  return ctx.consentUi.renderHostedDocument({
    body: [
      ctx.consentUi.renderPageIntro({
        title: "Access approved",
      }),
      ctx.consentUi.renderSurface({
        children: ctx.consentUi.renderResultState({
          // Not "revoke any single source grant independently": that promise
          // is not deliverable. `POST /grants/:grantId/revoke` exists and the
          // console proxies it, but no UI calls it — the only revoke control
          // that ships is the all-or-nothing package cascade at
          // `/apps/packages/:packageId`. Reversibility is what makes "yes"
          // feel safe, so promising a granularity the owner cannot reach is
          // worse than saying less.
          body: "Access is ready; you can close this page and go back to the app, or stop this app reading your data later in DataConnect.",
          title: "",
          tone: "neutral",
        }),
        surface: "human",
      }),
      ctx.consentUi.renderSurface({
        ariaLabel: "Technical package details",
        children: `<details class="hosted-ui-details"><summary>Details</summary>${ctx.consentUi.renderKeyValueList([
          { html: `<code>${ctx.consentUi.escapeHtml(packageId)}</code>`, label: "Package ID" },
          {
            html: childGrants
              .map((child) => `<code>${ctx.consentUi.escapeHtml(String(child.grant_id || ""))}</code>`)
              .join("<br>"),
            label: "Child grant IDs",
          },
          {
            html: `<code>${ctx.consentUi.escapeHtml(exchangeCode)}</code>`,
            label: "Consent exchange code",
          },
          { html: "<code>POST /consent/exchange</code>", label: "Redeem at" },
        ])}</details>`,
        surface: "protocol",
      }),
    ].join("\n"),
    consoleStyle: true,
    providerName: ctx.providerName,
    title: "Access approved",
  });
}

async function dispatchApproveResponse(
  ctx: MountAsConsentContext,
  req: RouteRequest,
  res: RouteResponse,
  grant: { grant_id: string; [k: string]: unknown },
  token: string,
  approvedRequestUri: string | undefined,
  packageInfo?: { package: boolean; package_id?: string | undefined }
): Promise<void> {
  const deviceCode = ctx.consentStore.parseRequestUri(approvedRequestUri ?? "");
  const isPackage = Boolean(packageInfo?.package);
  const oauthCode = isPackage
    ? await ctx.issueOAuthAuthorizationCodeForPackageDeviceCode(deviceCode, {
        packageId: packageInfo?.package_id ?? grant.grant_id,
        token,
      })
    : await ctx.issueOAuthAuthorizationCodeForDeviceCode(deviceCode, {
        grantId: grant.grant_id,
        token,
      });
  if (oauthCode) {
    res.redirect(
      302,
      // The issuer the app discovered when it asked, not this request's: the console answers from loopback.
      buildAuthorizationResponseUrl(oauthCode.redirect_uri, oauthCode.issuer ?? ctx.resolveIssuer(req), {
        code: oauthCode.code,
        state: oauthCode.state,
      })
    );
    return;
  }
  await ctx.agentConnectAttemptStore.complete(approvedRequestUri, { grant, status: "approved", token });
  if (isClientCall(req)) {
    applyCredentialResponseNoStoreHeaders(res);
    if (isPackage) {
      res.json({ grant, package_id: packageInfo?.package_id ?? grant.grant_id, token });
      return;
    }
    res.json({ grant, grant_id: grant.grant_id, token });
    return;
  }
  if (isPackage) {
    applyCredentialResponseNoStoreHeaders(res);
    res.send(await renderPackageApproveHtml(ctx, grant, packageInfo?.package_id ?? grant.grant_id, token));
    return;
  }
  // The HTML approval surface is the human-hosted owner consent page. The
  // bearer SHALL NOT appear anywhere in this response (browser history,
  // screenshots, screen-shares, password-manager autofill, chat
  // transcripts that paste the rendered page). Mint a single-use opaque
  // exchange code for the cold-agent handoff path; the client redeems it
  // at POST /consent/exchange to receive the bearer in a JSON body.
  // Spec: openspec/changes/harden-consent-token-handoff/specs/
  //       reference-implementation-architecture/spec.md
  applyCredentialResponseNoStoreHeaders(res);
  res.send(await renderApproveHtml(ctx, grant, token));
}

// Owner per-source narrowing keyed by staged source index. The narrowing
// directive is validated and enforced server-side (the AS may narrow, never
// widen); this adapter only normalizes transport shape. Two wire forms are
// accepted:
//   - JSON branch: a structured `source_narrowing` object (agent-friendly):
//       { "<index>": { streams?: string[], fields?: { [stream]: string[] }, since?: { [stream]: ISO } } }
//     A caller that names what it leaves out sends `declined_streams` for `streams`, and
//     `time_ranges: { [stream]: { since?, until? } }` when it moves the end of a window too.
//   - HTML form branch: flat fields the rendered ceremony posts:
//       narrow_streams_<index>            (repeated) - stream names to keep
//       narrow_fields_<index>__<stream>   (repeated) - field names to keep
//       narrow_since_<index>__<stream>    (single)   - tightened ISO since bound
//       narrow_since_day_<index>__<stream> (single)  - the day picked in place of that bound (`pickedStart`)
//     `<stream>` is base64url-encoded in the field name to stay key-safe.
interface SourceNarrowing {
  /** The streams to leave out, for a caller that names those and not the kept ones. JSON branch only. */
  declined_streams?: unknown[];
  fields?: Record<string, string[]>;
  since?: Record<string, string>;
  streams?: string[];
  /** Per stream, either end of a tighter window. JSON branch only. */
  time_ranges?: Record<string, unknown>;
}

function decodeStreamKey(encoded: string | undefined): string | null {
  if (!encoded) {
    return null;
  }
  try {
    return Buffer.from(encoded, "base64url").toString("utf8") || null;
  } catch {
    return null;
  }
}

function asStringArray(raw: unknown): string[] {
  const values = Array.isArray(raw) ? raw : [raw];
  return values.filter((value): value is string => typeof value === "string" && value.length > 0);
}

function parseStreamFieldMap(raw: unknown): Record<string, string[]> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return;
  }
  const fields: Record<string, string[]> = {};
  for (const [stream, fieldList] of Object.entries(raw as Record<string, unknown>)) {
    fields[stream] = asStringArray(fieldList);
  }
  return fields;
}

function parseStreamSinceMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return;
  }
  const since: Record<string, string> = {};
  for (const [stream, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" && value.length > 0) {
      since[stream] = value;
    }
  }
  return since;
}

function parseStructuredSourceNarrowing(raw: unknown): Record<number, SourceNarrowing> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return;
  }
  const out: Record<number, SourceNarrowing> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const index = Number(key);
    if (!CANONICAL_NON_NEGATIVE_INTEGER_KEY_RE.test(key)) {
      const err = new Error(`source_narrowing key '${key}' must be a staged source index`) as Error & {
        code?: string;
        param?: string;
      };
      err.code = "invalid_request";
      err.param = "source_narrowing";
      throw err;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      const err = new Error(`source_narrowing entry '${key}' must be an object`) as Error & {
        code?: string;
        param?: string;
      };
      err.code = "invalid_request";
      err.param = "source_narrowing";
      throw err;
    }
    const entry = value as Record<string, unknown>;
    const narrowing: SourceNarrowing = {};
    if (Array.isArray(entry.streams)) {
      narrowing.streams = asStringArray(entry.streams);
    }
    const fields = parseStreamFieldMap(entry.fields);
    if (fields) {
      narrowing.fields = fields;
    }
    const since = parseStreamSinceMap(entry.since);
    if (since) {
      narrowing.since = since;
    }
    if (Array.isArray(entry.declined_streams)) {
      narrowing.declined_streams = entry.declined_streams;
    }
    if (entry.time_ranges && typeof entry.time_ranges === "object" && !Array.isArray(entry.time_ranges)) {
      narrowing.time_ranges = entry.time_ranges as Record<string, unknown>;
    }
    out[index] = narrowing;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const CANONICAL_NON_NEGATIVE_INTEGER_KEY_RE = /^(0|[1-9][0-9]*)$/;
const NARROW_STREAMS_KEY = /^narrow_streams_(\d+)$/;
const NARROW_FIELDS_KEY = /^narrow_fields_(\d+)__(.+)$/;
const NARROW_SINCE_KEY = /^narrow_since_(\d+)__(.+)$/;
const FULL_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The start a person picked as a day, in the form of the start it replaces. A day is a UTC day, as in the hosted
 * picker (`normalizeScopeBound`): it starts at 00:00 UTC. A day that was not changed keeps the staged start exactly,
 * so a start inside a day does not move to its beginning, which would be earlier than the app asked for.
 */
function pickedStart(day: string, staged: string): string {
  if (utcDayOf(staged) === day) {
    return staged;
  }
  return FULL_DATE.test(day) && !FULL_DATE.test(staged) ? `${day}T00:00:00Z` : day;
}

function applyFlatNarrowingKey(out: Record<number, SourceNarrowing>, body: Readonly<Record<string, unknown>>, key: string): void {
  const raw = body[key];
  const ensure = (index: number): SourceNarrowing => {
    out[index] = out[index] || {};
    return out[index];
  };

  const streamsMatch = NARROW_STREAMS_KEY.exec(key);
  if (streamsMatch) {
    const narrowing = ensure(Number(streamsMatch[1]));
    narrowing.streams = [...(narrowing.streams || []), ...asStringArray(raw)];
    return;
  }

  const fieldsMatch = NARROW_FIELDS_KEY.exec(key);
  if (fieldsMatch) {
    const stream = decodeStreamKey(fieldsMatch[2]);
    if (!stream) {
      return;
    }
    const narrowing = ensure(Number(fieldsMatch[1]));
    narrowing.fields = narrowing.fields || {};
    narrowing.fields[stream] = [...(narrowing.fields[stream] || []), ...asStringArray(raw)];
    return;
  }

  const sinceMatch = NARROW_SINCE_KEY.exec(key);
  if (sinceMatch) {
    const stream = decodeStreamKey(sinceMatch[2]);
    // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
    const staged = asStringArray(raw)[0];
    if (!(stream && staged)) {
      return;
    }
    const day = asStringArray(body[key.replace("narrow_since_", "narrow_since_day_")])[0];
    const value = day ? pickedStart(day, staged) : staged;
    const narrowing = ensure(Number(sinceMatch[1]));
    narrowing.since = narrowing.since || {};
    narrowing.since[stream] = value;
  }
}

// HTML checkboxes for a dropped stream still post their field/since values (only
// the stream checkbox went unchecked). Prune field/since directives for any
// stream the owner dropped, so an unchecked stream does not produce a
// contradictory directive the strict server validator would reject. When the
// owner left every stream checked, `narrow_streams_<index>` carries the full
// staged set, so this pruning is a no-op for the common path.
function pruneDroppedStreamDirectives(narrowing: SourceNarrowing): void {
  if (!narrowing.streams) {
    return;
  }
  const kept = new Set(narrowing.streams);
  for (const stream of Object.keys(narrowing.fields || {})) {
    if (!kept.has(stream)) {
      delete narrowing.fields?.[stream];
    }
  }
  for (const stream of Object.keys(narrowing.since || {})) {
    if (!kept.has(stream)) {
      delete narrowing.since?.[stream];
    }
  }
}

function parseFlatFormNarrowing(body: Readonly<Record<string, unknown>>): Record<number, SourceNarrowing> | undefined {
  const out: Record<number, SourceNarrowing> = {};
  for (const key of Object.keys(body)) {
    applyFlatNarrowingKey(out, body, key);
  }
  for (const narrowing of Object.values(out)) {
    pruneDroppedStreamDirectives(narrowing);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function pruneFlatNarrowingToApprovedSources(
  narrowing: Record<number, SourceNarrowing> | undefined,
  approvedSourceIndexes: number[] | undefined
): Record<number, SourceNarrowing> | undefined {
  if (!(narrowing && approvedSourceIndexes)) {
    return narrowing;
  }
  const approved = new Set(approvedSourceIndexes);
  const pruned: Record<number, SourceNarrowing> = {};
  for (const [key, value] of Object.entries(narrowing)) {
    const index = Number(key);
    if (approved.has(index)) {
      pruned[index] = value;
    }
  }
  return Object.keys(pruned).length > 0 ? pruned : undefined;
}

function parseApprovedSourceIndexes(body: Readonly<Record<string, unknown>> | undefined): number[] | undefined {
  const raw = body?.approved_source_indexes;
  if (raw === undefined || raw === null) {
    return;
  }
  const values = Array.isArray(raw) ? raw : [raw];
  const indexes: number[] = [];
  for (const value of values) {
    const index = typeof value === "number" ? value : Number(value);
    if (Number.isInteger(index)) {
      indexes.push(index);
    }
  }
  return indexes;
}

// A page that showed a source's type choices marks it (`narrow_choice_<index>`). Such a source with every type
// unticked shares nothing, as the page's own count says, so it is dropped instead of falling back to the types
// first asked for. A source with no marker (another client, or no choices shown) keeps its meaning.
function withoutSourcesLeftEmpty(
  indexes: number[] | undefined,
  body: Readonly<Record<string, unknown>> | undefined
): number[] | undefined {
  if (!(indexes && body)) {
    return indexes;
  }
  return indexes.filter((index) => {
    if (body[`narrow_choice_${index}`] === undefined) {
      return true;
    }
    return asStringArray(body[`narrow_streams_${index}`]).length > 0;
  });
}

/** The same mark on a page for one source, which has no source tick to leave out. */
function leftEverythingOut(body: Readonly<Record<string, unknown>> | undefined): boolean {
  return body?.narrow_choice_0 !== undefined && asStringArray(body.narrow_streams_0).length === 0;
}

function isApproveAllConfirmed(body: Readonly<Record<string, unknown>> | undefined): boolean {
  const confirm = body?.confirm_approve_all;
  return confirm === true || confirm === "true" || confirm === "1" || confirm === "on";
}

function parseBatchApproveSelection(body: Readonly<Record<string, unknown>> | undefined): {
  approvedSourceIndexes?: number[];
  confirmedApproveAll?: boolean;
  sourceNarrowing?: Record<number, SourceNarrowing>;
} {
  const out: {
    approvedSourceIndexes?: number[];
    confirmedApproveAll?: boolean;
    sourceNarrowing?: Record<number, SourceNarrowing>;
  } = {};
  const approvedSourceIndexes = withoutSourcesLeftEmpty(parseApprovedSourceIndexes(body), body);
  if (approvedSourceIndexes) {
    out.approvedSourceIndexes = approvedSourceIndexes;
  }
  if (isApproveAllConfirmed(body)) {
    out.confirmedApproveAll = true;
  }
  const structured = parseStructuredSourceNarrowing(body?.source_narrowing);
  const flat = body ? parseFlatFormNarrowing(body) : undefined;
  const narrowing = structured ?? pruneFlatNarrowingToApprovedSources(flat, approvedSourceIndexes);
  if (narrowing) {
    out.sourceNarrowing = narrowing;
  }
  return out;
}

function hasBatchApproveSelection(selection: {
  approvedSourceIndexes?: readonly number[];
  confirmedApproveAll?: boolean;
  sourceNarrowing?: Readonly<Record<number, SourceNarrowing>>;
}): boolean {
  return (
    selection.approvedSourceIndexes !== undefined ||
    selection.confirmedApproveAll === true ||
    selection.sourceNarrowing !== undefined
  );
}

function hasBatchOnlyApproveSelection(selection: {
  approvedSourceIndexes?: readonly number[];
  confirmedApproveAll?: boolean;
}): boolean {
  return selection.approvedSourceIndexes !== undefined || selection.confirmedApproveAll === true;
}

// ─── Route mount ─────────────────────────────────────────────────────────────

export function mountAsConsent(app: AppLike, ctx: MountAsConsentContext): void {
  function resolveBaseUrlForRequest(req: RouteRequest): string | null {
    try {
      return ctx.resolveBaseUrl(req);
    } catch {
      return null;
    }
  }

  function pendingApprovalForPerson(id: string, scope: PersonScope): Promise<AsConsentDecisionPendingRow | null> {
    return ctx.getPersonalPendingConsent({ approvalId: id }, scope, { allowUnbound: "single-person", surface: "waiting" });
  }

  async function getPendingGrantFromRequestUri(
    requestUri: string,
    opts: { baseUrl: string | null; scope: PersonScope }
  ): Promise<{
    deviceCode: string | null;
    pending: PendingGrant | null;
  }> {
    const deviceCode = ctx.consentStore.parseRequestUri(requestUri);
    if (!deviceCode) {
      return { deviceCode: null, pending: null };
    }
    if (!(await ctx.canReadPendingConsent(deviceCode, opts.scope, { allowUnbound: true, surface: "link" }))) {
      return { deviceCode, pending: null };
    }
    const pending = await ctx.consentStore.getPendingConsentByDeviceCode(deviceCode, {
      baseUrl: opts.baseUrl,
      personalScope: { allowUnbound: true, scope: opts.scope, surface: "link" },
      subjectId: opts.scope.personId,
    });
    return { deviceCode, pending };
  }

  async function consentDisplayFacts(pending: PendingGrant, owner: string, deviceCode: string | null) {
    const clientId = pending.request.client?.client_id;
    const host = clientId && ctx.resolveReturnHost
      ? ctx.resolveReturnHost(clientId, deviceCode).then(
          returnHost => ({ returnHost }),
          () => ({ returnHost: null }),
        )
      : null;
    const [sourceNames, returnTo] = await Promise.all([resolveSourceNames(pending, owner), host]);
    return { sourceNames, pending: { ...pending, ...returnTo } };
  }

  function resolveSourceNames(pending: PendingGrant, owner: string): Promise<ConsentSourceName[] | undefined> {
    return resolvePendingSourceNames(pending, ctx.resolveSourceName ?? (async () => null), owner);
  }

  /** The decision's dependencies, plus the denied callback read by the same person scope as the denial. */
  function buildConsentDecisionDeps(req: RouteRequest): AsConsentDecisionDependencies & {
    readDeniedResponse: (deviceCode: string) => Promise<DeniedOAuthResponse | null>;
  } {
    const baseUrl = resolveBaseUrlForRequest(req);
    const owner = ownDataOwner(req);
    const scope = ownPersonScope(req);
    return {
      approveGrant: async (deviceCode, _subjectId, opts2) => {
        if (!(await ctx.canReadPendingConsent(deviceCode, scope, { allowUnbound: true, surface: "link" }))) {
          throw Object.assign(new Error("Pending consent request not found"), { code: "not_found" });
        }
        return ctx.consentStore.approveGrant(deviceCode, owner, { ...(opts2 || {}), baseUrl, expectedSubjectId: owner });
      },
      buildPendingConsentRequestUri: (deviceCode) => ctx.buildPendingConsentRequestUri(deviceCode),
      denyGrant: (deviceCode) => ctx.consentStore.denyGrant(deviceCode, { scope }),
      getPendingConsentByApprovalId: (id) => pendingApprovalForPerson(id, scope),
      readDeniedResponse: async (deviceCode) => (await ctx.readDeniedOAuthResponse?.(deviceCode, scope)) ?? null,
      getPendingFromRequestUri: async (uri) => {
        const deviceCode = ctx.consentStore.parseRequestUri(uri);
        if (!deviceCode) {
          return { deviceCode: null, pending: null };
        }
        try {
          const row = await ctx.getPersonalPendingConsent({ deviceCode }, scope, { allowUnbound: true, surface: "link" });
          const pending = row?.status === "pending" && typeof row.request_id === "string" && typeof row.trace_id === "string"
            ? { request: { trace_context: { request_id: row.request_id, trace_id: row.trace_id } } }
            : null;
          return { deviceCode, pending };
        } catch (err) {
          // A damaged request cannot be displayed, but the decision must still reach it: deny
          // needs nothing from the body and approve is refused by the store.
          if (isDamagedPendingRequestError(err)) {
            return { deviceCode, pending: null };
          }
          throw err;
        }
      },
    };
  }

  function requestUriFrom(req: RouteRequest): string | null | undefined {
    return (req.body?.request_uri || req.query.request_uri) as string | null | undefined;
  }

  async function resolveConsentReviewRequestUri(req: RouteRequest): Promise<string | null> {
    const requestUri = requestUriFrom(req);
    const approvalId = (req.body?.approval_id || req.query.approval_id) as string | null | undefined;
    if (requestUri && approvalId) {
      const err = new Error("Specify either request_uri or approval_id, not both") as Error & {
        code?: string;
      };
      err.code = "invalid_request";
      throw err;
    }
    if (requestUri) {
      return requestUri;
    }
    if (!approvalId) {
      return null;
    }
    const pending = await pendingApprovalForPerson(approvalId, ownPersonScope(req));
    if (pending?.status !== "pending") {
      return null;
    }
    return ctx.buildPendingConsentRequestUri(pending.device_code);
  }

  async function rejectInvalidReviewedBatchApproval(
    req: RouteRequest,
    res: RouteResponse,
    requestUri: string | null | undefined,
    batchSelection: ReturnType<typeof parseBatchApproveSelection>
  ): Promise<boolean> {
    if (!(requestUri && req.body?.approval_review_revision)) {
      return false;
    }
    const deviceCode = ctx.consentStore.parseRequestUri(requestUri);
    if (!deviceCode) {
      return false;
    }
    const { pending } = await getPendingGrantFromRequestUri(requestUri, {
      baseUrl: resolveBaseUrlForRequest(req),
      scope: ownPersonScope(req),
    });
    if (!pending?.batch) {
      return false;
    }
    if (hasBatchApproveSelection(batchSelection)) {
      ctx.pdppError(res, 400, "invalid_request", "Reviewed batch approval must not submit source choices again");
      return true;
    }
    return false;
  }

  function rejectFinalApprovalFrozenFacts(req: RouteRequest, res: RouteResponse): boolean {
    if (req.body?.subject_id !== undefined || req.query.subject_id !== undefined) {
      ctx.pdppError(res, 400, "invalid_request", "subject_id is only accepted during consent review");
      return true;
    }
    if (req.body?.ai_training_consented !== undefined) {
      ctx.pdppError(res, 400, "invalid_request", "ai_training_consented is only accepted during consent review");
      return true;
    }
    return false;
  }

  /** The signed-in person's view of an app's request to restore grant history; null for any other request. */
  async function pendingLifecycleRecovery(req: RouteRequest, requestUri: string | null | undefined) {
    const deviceCode = requestUri ? ctx.consentStore.parseRequestUri(requestUri) : null;
    const { lifecycleRecovery } = ctx;
    if (!(deviceCode && lifecycleRecovery)) {
      return null;
    }
    const scope = ownPersonScope(req);
    const pending = await lifecycleRecovery.read(deviceCode, scope);
    return pending && { ...pending, approve: () => lifecycleRecovery.approve(deviceCode, scope) };
  }

  // Primary consent shell for the current provider-connect request/approval profile.
  app.get(
    "/consent",
    ctx.ownerAuth.requireOwnerSession as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse): Promise<void> => {
      try {
        const requestUri = await resolveConsentReviewRequestUri(req);
        if (!requestUri) {
          ctx.pdppError(res, 400, "invalid_request", "request_uri or approval_id is required");
          return;
        }
        const recovery = await pendingLifecycleRecovery(req, requestUri);
        if (recovery && isClientCall(req)) {
          if (recovery.review) {
            res.json(lifecycleRecoveryReviewJson(recovery.review));
            return;
          }
          sendRecoveryRefusal(res);
          return;
        }
        if (recovery) {
          const csrf = ctx.ownerAuth.ensureCsrfToken(req, res);
          res.send(
            recovery.review
              ? renderLifecycleRecoveryHtml(
                  recovery.review,
                  requestUri,
                  csrf,
                  ctx.ownerAuth.csrfFieldName,
                  ctx.providerName,
                  ctx.consentUi,
                  recovery.userCode
                )
              : renderUnmetRequestHtml(
                  RECOVERY_UNMET_REASON,
                  requestUri,
                  csrf,
                  ctx.ownerAuth.csrfFieldName,
                  ctx.providerName,
                  ctx.consentUi
                )
          );
          return;
        }
        const scope = ownPersonScope(req);
        const { deviceCode, pending } = await getPendingGrantFromRequestUri(requestUri, {
          baseUrl: resolveBaseUrlForRequest(req),
          scope,
        });
        if (!pending) {
          // Core "Authorization privacy boundary": the app is answered as if the person declined, once they have seen this.
          if (deviceCode && !isClientCall(req) && (await ctx.canDeclinePendingConsent(deviceCode, scope))) {
            res.send(
              renderUnmetRequestHtml(
                ACCOUNT_NOT_YOURS_REASON,
                requestUri,
                ctx.ownerAuth.ensureCsrfToken(req, res),
                ctx.ownerAuth.csrfFieldName,
                ctx.providerName,
                ctx.consentUi
              )
            );
            return;
          }
          res.status(404).send(renderPendingConsentNotFoundHtml(ctx.providerName, ctx.consentUi));
          return;
        }
        const display = await consentDisplayFacts(pending, ownDataOwner(req), deviceCode);
        const csrfToken = ctx.ownerAuth.ensureCsrfToken(req, res);
        res.send(
          renderPendingGrantConsentHtml(
            display.pending,
            requestUri,
            csrfToken,
            ctx.ownerAuth.csrfFieldName,
            ctx.providerName,
            ctx.consentUi,
            display.sourceNames,
            req.query.technical === "1"
          )
        );
      } catch (err) {
        const requestUri =
          isOwnerOnlyRefusal(err) && req.accepts(["json", "html"]) === "html"
            ? await resolveConsentReviewRequestUri(req).catch(() => null)
            : null;
        if (requestUri) {
          res.send(
            renderUnmetRequestHtml(
              ownerRefusalReason(err as Error),
              requestUri,
              ctx.ownerAuth.ensureCsrfToken(req, res),
              ctx.ownerAuth.csrfFieldName,
              ctx.providerName,
              ctx.consentUi
            )
          );
          return;
        }
        ctx.handleError(res, err);
      }
    }
  );

  app.post(
    "/consent/review",
    { contract: "reviewConsent" } as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.ownerAuth.requireOwnerSession as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.requireReadAuthority,
    ctx.ownerAuth.requireCsrf as RouteArg<RouteHandler | MiddlewareFn>,
    async (req: RouteRequest, res: RouteResponse): Promise<void> => {
      try {
        // A browser form post here is the Allow on a page drawn before the review, so it carries the person's own tick
        // like every other Allow, even if the caller asks for a different response representation. A client call
        // only stages the review and approves nothing; its approval is refused at `/consent/approve`
        // without the same tick.
        if (!isClientCall(req) && !isApprovalConfirmed(req.body)) {
          ctx.pdppError(res, approvalNotConfirmed.status, approvalNotConfirmed.code, approvalNotConfirmed.message);
          return;
        }
        const scope = ownPersonScope(req);
        const subjectId = scope.personId;
        const batchSelection = parseBatchApproveSelection(req.body);
        // The page showed type choices and every one is unticked: never read that as "everything asked for".
        if (batchSelection.approvedSourceIndexes === undefined && leftEverythingOut(req.body)) {
          ctx.pdppError(res, 400, "invalid_request", approvalNeedsType);
          return;
        }
        const requestUri = await resolveConsentReviewRequestUri(req);
        if (!requestUri) {
          ctx.pdppError(res, 400, "invalid_request", "request_uri or approval_id is required");
          return;
        }
        const deviceCode = ctx.consentStore.parseRequestUri(requestUri);
        if (!deviceCode) {
          ctx.pdppError(res, 400, "invalid_request", "request_uri is invalid");
          return;
        }
        if (!(await ctx.canReadPendingConsent(deviceCode, scope, { allowUnbound: true, surface: "link" }))) {
          res.status(404).send(renderPendingConsentNotFoundHtml(ctx.providerName, ctx.consentUi));
          return;
        }
        // The owner may end this access at a time of their own choice; the reviewed page and the grant then carry it.
        const ownerEnd = req.body?.expires_at === undefined ? null : resolveExactGrantExpiry(req.body.expires_at);
        if (ownerEnd && "error" in ownerEnd) {
          ctx.pdppError(res, 400, "invalid_request", ownerEnd.error, "expires_at");
          return;
        }
        const pending = await ctx.consentStore.getPendingConsentByDeviceCode(deviceCode, {
          ai_training_consented: req.body?.ai_training_consented,
          baseUrl: resolveBaseUrlForRequest(req),
          finalizeReview: true,
          ...(ownerEnd ? { ownerExpiresAt: ownerEnd.expiresAt } : {}),
          personalScope: { allowUnbound: true, scope, surface: "link" },
          subjectId,
          ...batchSelection,
        });
        if (!pending) {
          res.status(404).send(renderPendingConsentNotFoundHtml(ctx.providerName, ctx.consentUi));
          return;
        }
        if (pending.accountChoice) {
          // There is nothing to review until the owner says which account. A browser goes back to the question.
          if (isClientCall(req)) {
            ctx.pdppError(res, 409, "account_choice_required", "Choose which account to share on the approval page");
            return;
          }
          res.redirect(303, `/consent?request_uri=${encodeURIComponent(requestUri)}`);
          return;
        }
        if (pending.batch !== true && hasBatchOnlyApproveSelection(batchSelection)) {
          ctx.pdppError(res, 400, "invalid_request", "Single approval review does not accept batch choices");
          return;
        }
        if (!pending.reviewRevision) {
          ctx.pdppError(res, 400, "invalid_request", "Approval review could not be finalized");
          return;
        }
        if (req.accepts(["html", "json"]) === "json") {
          if (!pending.review) {
            ctx.pdppError(res, 400, "invalid_request", "Approval review artifact is unavailable");
            return;
          }
          // The console uses the declaration retained with this request for
          // its labels. Current catalogue text can differ from reviewed text.
          const display = typeof req.body?.approval_id === "string" && pending.consentDisplay
            ? {
                sourceName: pending.consentDisplay.sourceName,
                allStreamsCount: pending.consentDisplay.allStreamsCount,
                fieldCounts: pending.consentDisplay.fieldCounts,
                streamLabels: pending.consentDisplay.streamLabels,
                timeTerms: pending.consentDisplay.timeTerms,
                accounts: consentDisplayAccounts(await resolveSourceNames(pending, ownDataOwner(req))),
              }
            : undefined;
          res.json({
            approval_review: pending.review,
            approval_review_revision: pending.reviewRevision,
            batch: pending.batch === true,
            request_uri: requestUri,
            ...(display ? { consent_display: display } : {}),
          });
          return;
        }
        const display = await consentDisplayFacts(pending, ownDataOwner(req), deviceCode);
        const csrfToken = ctx.ownerAuth.ensureCsrfToken(req, res);
        res.send(
          renderPendingGrantConsentHtml(
            display.pending,
            requestUri,
            csrfToken,
            ctx.ownerAuth.csrfFieldName,
            ctx.providerName,
            ctx.consentUi,
            display.sourceNames
          )
        );
      } catch (err) {
        // The request itself cannot be met: the person reads why on the page that lets them send the app back. A choice
        // of theirs that cannot be used is refused below, because they can choose again.
        const accessDenied = err instanceof Error && "code" in err && err.code === "access_denied";
        if (isOwnerOnlyRefusal(err) && (accessDenied || (err as { owner_reason?: string }).owner_reason) && !isClientCall(req) && req.accepts(["html", "json"]) !== "json") {
          const requestUri = await resolveConsentReviewRequestUri(req).catch(() => null);
          if (requestUri) {
            res.send(renderUnmetRequestHtml(
              ownerRefusalReason(err as Error),
              requestUri,
              ctx.ownerAuth.ensureCsrfToken(req, res),
              ctx.ownerAuth.csrfFieldName,
              ctx.providerName,
              ctx.consentUi
            ));
            return;
          }
        }
        if (accessDenied) {
          ctx.pdppError(res, 403, "access_denied", (err as Error).message);
          return;
        }
        const refusedStart = err instanceof Error && "param" in err && err.param === START_NARROWING_PARAM;
        if (refusedStart && prefersHtmlErrorPage(req.headers?.accept) && !isClientCall(req)) {
          const requestUri = await resolveConsentReviewRequestUri(req).catch(() => null);
          res.status(400).send(renderHostedErrorPage({
            ...(requestUri ? { back: { href: `/consent?request_uri=${encodeURIComponent(requestUri)}`, label: "Choose again" } } : {}),
            code: "start_date",
            providerName: ctx.providerName,
            refusedStatus: 400,
            ui: ctx.consentUi,
          }));
          return;
        }
        ctx.handleError(res, err);
      }
    }
  );

  // The owner's answer to "which account?". It approves nothing: the usual review of that account follows.
  app.post(
    "/consent/account",
    ctx.ownerAuth.requireOwnerSession as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.requireReadAuthority,
    ctx.ownerAuth.requireCsrf as RouteArg<RouteHandler | MiddlewareFn>,
    async (req: RouteRequest, res: RouteResponse): Promise<void> => {
      showFormErrorsAsPage(ctx, req, res);
      try {
        const requestUri = await resolveConsentReviewRequestUri(req);
        const deviceCode = requestUri ? ctx.consentStore.parseRequestUri(requestUri) : null;
        if (!(requestUri && deviceCode)) {
          ctx.pdppError(res, 400, "invalid_request", "request_uri or approval_id is required");
          return;
        }
        const scope = ownPersonScope(req);
        if (!(await ctx.canReadPendingConsent(deviceCode, scope, { allowUnbound: true, surface: "link" }))) {
          res.status(404).send(renderPendingConsentNotFoundHtml(ctx.providerName, ctx.consentUi));
          return;
        }
        // One `account_<source position>` answer for each source that was asked about.
        const instanceIds = Object.fromEntries(
          Object.entries(req.body ?? {}).flatMap(([name, value]) =>
            name.startsWith("account_") && typeof value === "string" ? [[name.slice("account_".length), value]] : []
          )
        );
        await ctx.consentStore.choosePendingConsentAccount(deviceCode, { instanceIds, scope });
        if (isClientCall(req)) {
          res.json({ request_uri: requestUri });
          return;
        }
        res.redirect(303, `/consent?request_uri=${encodeURIComponent(requestUri)}`);
      } catch (err) {
        // The same page an unknown request gets (see choosePendingConsentAccount).
        if (err instanceof Error && "code" in err && err.code === "not_found") {
          res.status(404).send(renderPendingConsentNotFoundHtml(ctx.providerName, ctx.consentUi));
          return;
        }
        ctx.handleError(res, err);
      }
    }
  );

  // Consent approve/deny decision semantics (approval_id → request_uri
  // resolution, deviceCode resolution, store call, error mapping) live
  // in the canonical `as.consent.decision` operation
  // (operations/as-consent-decision). The host adapter owns owner-session
  // + CSRF enforcement, subject-id resolution, content negotiation
  // between the JSON and HTML approve branches, exchange-code minting,
  // and HTML rendering.
  app.post(
    "/consent/approve",
    { contract: "approveConsent" } as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.ownerAuth.requireOwnerSession as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.requireReadAuthority,
    ctx.ownerAuth.requireCsrf as RouteArg<RouteHandler | MiddlewareFn>,
    async (req: RouteRequest, res: RouteResponse): Promise<void> => {
      showFormErrorsAsPage(ctx, req, res);
      try {
        // One request or a batch: nothing is approved without the person's confirmation.
        if (!isApprovalConfirmed(req.body)) {
          ctx.pdppError(res, approvalNotConfirmed.status, approvalNotConfirmed.code, approvalNotConfirmed.message);
          return;
        }
        const batchSelection = parseBatchApproveSelection(req.body);
        const requestUri = requestUriFrom(req);
        if (rejectFinalApprovalFrozenFacts(req, res)) {
          return;
        }
        const recovery = await pendingLifecycleRecovery(req, requestUri);
        if (recovery) {
          const delivery = await recovery.approve();
          if (!delivery) {
            sendRecoveryRefusal(res);
            return;
          }
          if (delivery.kind === "device") {
            // The device that asked is waiting for the answer at the token endpoint.
            if (isClientCall(req)) {
              res.json({ status: "approved" });
              return;
            }
            const title = "Access to grant history restored";
            res.send(ctx.consentUi.renderHostedDocument({
              body: [
                ctx.consentUi.renderPageIntro({ title }),
                ctx.consentUi.renderSurface({
                  children: ctx.consentUi.renderResultState({
                    body: "You can close this page and go back to the app.",
                    title: "",
                    tone: "neutral",
                  }),
                  surface: "human",
                }),
              ].join("\n"),
              consoleStyle: true,
              providerName: ctx.providerName,
              title,
            }));
            return;
          }
          const location = buildAuthorizationResponseUrl(
            delivery.redirectUri,
            delivery.issuer ?? ctx.resolveIssuer(req),
            { code: delivery.code, state: delivery.state }
          );
          applyCredentialResponseNoStoreHeaders(res);
          if (isClientCall(req)) {
            res.json({ redirect_uri: location });
            return;
          }
          res.redirect(302, location);
          return;
        }
        if (await rejectInvalidReviewedBatchApproval(req, res, requestUri, batchSelection)) {
          return;
        }
        const outcome = await executeAsConsentDecision(
          {
            action: "approve",
            approvalId: (req.body?.approval_id || req.query.approval_id) as string | null | undefined,
            approveOptions: {
              approval_review_revision: req.body?.approval_review_revision,
              ...(req.body?.approval_review_revision ? {} : batchSelection),
            },
            requestUri,
          },
          buildConsentDecisionDeps(req)
        );
        if (outcome.outcome === "failure") {
          ctx.pdppError(res, outcome.status, outcome.errorCode, outcome.errorMessage);
          return;
        }
        if (outcome.traceContext?.request_id) {
          res.setHeader("Request-Id", outcome.traceContext.request_id);
        }
        if (outcome.traceContext?.trace_id) {
          ctx.setReferenceTraceId(res, outcome.traceContext.trace_id);
        }
        // Only the approve branch has grant + token on the outcome.
        if (outcome.action !== "approve") {
          return;
        }
        // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
        const approvedRequestUri = (req.body?.request_uri || req.query?.request_uri) as string | undefined;
        await dispatchApproveResponse(
          ctx,
          req,
          res,
          outcome.grant,
          outcome.token,
          approvedRequestUri,
          outcome.package ? { package: true, package_id: outcome.package_id } : undefined
        );
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );

  app.post(
    "/consent/deny",
    ctx.ownerAuth.requireOwnerSession as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.requireReadAuthority,
    ctx.ownerAuth.requireCsrf as RouteArg<RouteHandler | MiddlewareFn>,
    async (req: RouteRequest, res: RouteResponse): Promise<void> => {
      showFormErrorsAsPage(ctx, req, res);
      try {
        const deps = buildConsentDecisionDeps(req);
        const committed: { deviceCode: string | null } = { deviceCode: null };
        // Core "Lifecycle recovery": a request naming a grant that is not this app's ends as an invalid request, not as the
        // owner's refusal.
        const recovery = await pendingLifecycleRecovery(req, requestUriFrom(req));
        const outcome = await executeAsConsentDecision(
          {
            action: "deny",
            // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
            approvalId: (req.body?.approval_id || req.query?.approval_id) as string | null | undefined,
            // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
            requestUri: (req.body?.request_uri || req.query?.request_uri) as string | null | undefined,
          },
          {
            ...deps,
            denyGrant: async (deviceCode) => {
              const changed = await deps.denyGrant(deviceCode);
              if (changed) committed.deviceCode = deviceCode;
              return changed;
            },
          }
        );
        if (outcome.outcome === "failure") {
          ctx.pdppError(res, outcome.status, outcome.errorCode, outcome.errorMessage);
          return;
        }
        if (outcome.traceContext?.request_id) {
          res.setHeader("Request-Id", outcome.traceContext.request_id);
        }
        if (outcome.traceContext?.trace_id) {
          ctx.setReferenceTraceId(res, outcome.traceContext.trace_id);
        }
        if (outcome.action !== "deny") {
          ctx.pdppError(res, 500, "server_error", "Consent denial returned an invalid outcome");
          return;
        }
        await ctx.agentConnectAttemptStore.fail(outcome.requestUri, "denied");
        // A missing or unreadable return target does not undo the recorded denial.
        const callback = committed.deviceCode ? await deps.readDeniedResponse(committed.deviceCode).catch(() => null) : null;
        if (callback) {
          // The issuer recorded at /authorize, as the approval redirect uses it; the resolver only when none was kept.
          res.redirect(
            302,
            buildAuthorizationResponseUrl(callback.redirectUri, callback.issuer ?? ctx.resolveIssuer(req), {
              ...(recovery && !recovery.review
                ? { error: "invalid_authorization_details", error_description: "The grant-lifecycle request was rejected" }
                : { error: "access_denied", error_description: "The owner denied the request" }),
              state: callback.state,
            })
          );
          return;
        }
        res.send(
          ctx.consentUi.renderHostedDocument({
            body: [
              ctx.consentUi.renderPageIntro({
                title: "Nothing was shared",
              }),
              ctx.consentUi.renderSurface({
                children: ctx.consentUi.renderResultState({
                  body: HOSTED_DENIAL_COPY.body,
                  title: HOSTED_DENIAL_COPY.title,
                  // Refusing is a normal outcome, not a failure. `danger`
                  // painted the owner's own correct decision in the error
                  // colour.
                  tone: "neutral",
                }),
              }),
            ].join("\n"),
            consoleStyle: true,
            providerName: ctx.providerName,
            title: "Nothing was shared",
          })
        );
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );

  // Reference-only redemption surface for the human-hosted approval flow.
  // The HTML branch of POST /consent/approve embeds an opaque single-use code
  // instead of the live bearer; the client (or human relaying for the client)
  // redeems the code here to receive the same JSON body the JSON branch of
  // POST /consent/approve already returns. Spec:
  //   openspec/changes/harden-consent-token-handoff/specs/
  //     reference-implementation-architecture/spec.md
  // Consent-exchange-code redemption semantics live in the canonical
  // `as.consent.exchange` operation (operations/as-consent-exchange).
  app.post(
    "/consent/exchange",
    { contract: "exchangeConsentCode" } as RouteArg<RouteHandler | MiddlewareFn>,
    async (req: RouteRequest, res: RouteResponse): Promise<void> => {
      try {
        applyCredentialResponseNoStoreHeaders(res);
        const outcome = await executeAsConsentExchange(
          {
            code: typeof req.body?.code === "string" ? req.body.code : null,
            proof: typeof req.body?.proof === "string" ? req.body.proof : null,
          },
          { consumeConsentExchangeCode: ctx.consumeConsentExchangeCode }
        );
        if (outcome.outcome === "success") {
          res.json(outcome.envelope);
          return;
        }
        ctx.pdppError(res, outcome.status, outcome.errorCode, outcome.errorMessage);
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}
