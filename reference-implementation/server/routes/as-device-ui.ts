// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// HTTP adapter for the AS owner device-verification UI route family.
//
// Behaviour-preserving extraction from `server/index.js` per the OpenSpec
// change `split-reference-server-by-route-family` (§6).
//
// Covers:
//   GET  /device          — owner-session-gated code-entry page; it looks nothing up and counts nothing
//   POST /device/lookup   — owner-session + CSRF gated: checks the typed code (one place in the owner's
//                           budget, given back on a right code) and shows the approval form
//   POST /device/approve  — owner-session + CSRF gated device-code approval
//   POST /device/deny     — owner-session + CSRF gated device-code denial
//   POST /oauth/owner_bearer — owner-session + CSRF gated one-step owner bearer for the
//                            console (no pending request is created)
//
// Auth posture: all four routes require an owner session. The POSTs
// additionally require CSRF enforcement (JSON requests are exempt, owner-csrf.ts).
//
// Canonical operation:
//   operations/as-device-decision/index.ts → approve/deny semantics,
//     approval_id→user_code resolution, error mapping

import { timingSafeEqual } from "node:crypto";
import { approvalLabels } from "@pdpp/display";
import { countWords } from "@pdpp/display/plain-words";
import {
  type AsDeviceDecisionDependencies,
  executeAsDeviceCodeLookup,
  executeAsDeviceDecision,
} from "../../operations/as-device-decision/index.ts";
import { type PersonScope, ownPersonScope } from "../person-scope.ts";
import type { ReadAuthority } from "../read-authority.ts";
import type { RouteArg } from "./_route-contract.ts";
import { getRegisteredClient } from "../auth.ts";
import { CONSOLE_BEARER_PROOF_ENV, CONSOLE_BEARER_PROOF_HEADER } from "../reference-local-defaults.ts";
import { OWNER_CSRF_FIELD_NAME } from "../owner-csrf.ts";

// ─── Minimal structural types ────────────────────────────────────────────────

interface RouteRequest {
  readonly readAuthority?: ReadAuthority;
  readonly acceptsLanguages?: () => string[];
  readonly body?: Record<string, unknown> | null;
  readonly headers?: {
    readonly accept?: string;
    readonly [CONSOLE_BEARER_PROOF_HEADER]?: string | readonly string[];
  };
  readonly query?: Readonly<Record<string, unknown>>;
}

interface RouteResponse {
  send: (body: string) => unknown;
  setHeader: (name: string, value: string) => unknown;
  status: (code: number) => RouteResponse;
}

type NextFn = () => void;
type MiddlewareFn = (req: RouteRequest, res: RouteResponse, next: NextFn) => Promise<void> | void;
type RouteHandler = (req: RouteRequest, res: RouteResponse) => Promise<void>;

interface AppLike {
  get: (path: string, ...args: RouteArg<RouteHandler | MiddlewareFn>[]) => AppLike;
  post: (path: string, ...args: RouteArg<RouteHandler | MiddlewareFn>[]) => AppLike;
}

type DeviceAction = "approve" | "deny" | "lookup";

function deviceLanguage(req: RouteRequest): string {
  for (const tag of req.acceptsLanguages?.() ?? []) {
    try {
      const [language] = Intl.NumberFormat.supportedLocalesOf(tag);
      if (language) return language;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return "en-US";
}

/** A wait in words a person can plan around: "about 7 minutes", never a bare count of seconds. */
function formatWait(seconds: number, language: string): string {
  if (seconds < 60) {
    return "less than a minute";
  }
  const minutes = Math.ceil(seconds / 60);
  return `about ${countWords(minutes, { one: "minute", other: "minutes" }, language)}`;
}

function deviceErrorSentence(action: DeviceAction, code: string, language: string, retryAfterSeconds?: number): string {
  if (code === "owner_session_required") {
    return "Sign in again to continue.";
  }
  if (code === "too_many_attempts") {
    const wait =
      retryAfterSeconds === undefined
        ? "Wait a few minutes, then try again."
        : `You can try again in ${formatWait(retryAfterSeconds, language)}.`;
    // The request itself can still be decided by id from the console's list of waiting requests.
    return `Too many wrong codes. ${wait} You can also allow or deny the request from the list of waiting requests in the DataConnect console.`;
  }
  if (code === "subject_not_permitted") {
    return "This install approves devices for its own person only. Nothing was approved.";
  }
  if (code === "invalid_grant" || code === "not_found" || code === "expired_token") {
    return "This request is no longer available.";
  }
  if (action === "lookup") {
    return "We could not check this code. Please try again.";
  }
  return `We could not ${action} this request. Please try again.`;
}

/**
 * A device request is decided for the person in the read authority, never for a name in the form. A form that
 * names that same person is the same thing and goes ahead; a form that names anyone else is refused, so nobody is
 * told "approved for X" while the grant goes elsewhere. Returns true when it refused (and has replied).
 */
function refusesOtherSubject(
  req: RouteRequest,
  res: RouteResponse,
  ctx: MountAsDeviceUiContext,
  personSubjectId: string,
  action: DeviceAction
): boolean {
  const named: unknown = req.body?.subject_id;
  if (named === undefined || named === null || named === "" || named === personSubjectId) return false;
  replyDeviceError(
    req,
    res,
    ctx,
    403,
    "subject_not_permitted",
    "A device request is decided for the person signed in, not for another account.",
    action
  );
  return true;
}

function replyDeviceError(
  req: RouteRequest,
  res: RouteResponse,
  ctx: MountAsDeviceUiContext,
  status: number,
  code: string,
  message: string,
  action: DeviceAction,
  retryAfterSeconds?: number
): void {
  if (status === 429 && retryAfterSeconds !== undefined) {
    res.setHeader("Retry-After", String(retryAfterSeconds));
  }
  if (!req.headers?.accept?.includes("text/html")) {
    ctx.oauthError(res, status, code, message);
    return;
  }

  const safeMessage = ctx.ui.escapeHtml(deviceErrorSentence(action, code, deviceLanguage(req), retryAfterSeconds));
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.status(status).send(
    ctx.ui.renderHostedDocument({
      body: [
        ctx.ui.renderPageIntro({ title: "Connect a device" }),
        `<p class="hosted-ui-error" role="alert">${safeMessage}</p>`,
        // RAISE-RULES 6: a failed state offers "Try again".
        '<div class="hosted-ui-actions"><a class="hosted-ui-button" href="/device">Try again</a></div>',
      ].join("\n"),
      consoleStyle: true,
      providerName: ctx.providerName,
      title: "Connect a device",
    })
  );
}

function formatDeviceExpiry(value: unknown, language: string): string {
  let expiresAt: number;
  if (typeof value === "number") {
    expiresAt = value < 10_000_000_000 ? value * 1000 : value;
  } else {
    expiresAt = Date.parse(String(value ?? ""));
  }
  if (!Number.isFinite(expiresAt)) {
    return "Time unavailable";
  }

  const seconds = Math.ceil((expiresAt - Date.now()) / 1000);
  if (seconds <= 0) {
    return "Expired";
  }
  if (seconds < 60) {
    return "in less than a minute";
  }
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) {
    return `in ${countWords(minutes, { one: "minute", other: "minutes" }, language)}`;
  }
  const hours = Math.ceil(minutes / 60);
  if (hours < 24) {
    return `in ${countWords(hours, { one: "hour", other: "hours" }, language)}`;
  }
  const days = Math.ceil(hours / 24);
  return `in ${countWords(days, { one: "day", other: "days" }, language)}`;
}

// ─── Hosted-UI rendering surface (injected to avoid importing .js directly) ──

export interface HostedUiRenderer {
  escapeHtml: (input: unknown) => string;
  renderEmptyState: (opts: {
    form?: {
      method: string;
      action: string;
      hidden?: Array<{ name: string; value: string }>;
      submitLabel: string;
      fields: Array<{
        name: string;
        label: string;
        value: string;
        autofocus?: boolean;
        autocomplete?: string;
      }>;
    };
  }) => string;
  renderHostedDocument: (opts: { title: string; providerName: string; body: string; consoleStyle?: boolean }) => string;
  renderKeyValueList: (items: Array<{ label: string; value?: unknown; html?: string }>) => string;
  renderPageIntro: (opts: { eyebrow?: string; title: string; lede?: string }) => string;
  renderResultState: (opts: { tone: string; title: string; body: string }) => string;
  renderSurface: (opts: { surface?: string; children: string }) => string;
}

// ─── Injected capabilities ───────────────────────────────────────────────────

export interface OwnerDeviceAuthPendingRow {
  readonly client_id: string;
  readonly expires_at: unknown;
  readonly user_code: string;
}

export interface MountAsDeviceUiContext {
  /** Device-decision store capabilities. */
  deviceDecision: Omit<AsDeviceDecisionDependencies<PersonScope>, "getByApprovalId"> & {
    getByApprovalId: (id: string, scope: PersonScope) => ReturnType<AsDeviceDecisionDependencies["getByApprovalId"]>;
  };
  /** Generates a fresh CSRF token and sets it in the response. */
  ensureCsrfToken: (req: RouteRequest, res: RouteResponse) => string;
  /** Issues a first-party client's owner bearer in one step; throws a typed auth error on refusal. */
  issueFirstPartyBearer: (
    clientId: string,
    scope: PersonScope,
    authorizationFence: { credentialRevision?: string | null; sessionIdHash?: string } | undefined,
    internalConsole: boolean
  ) => Promise<unknown> | unknown;
  /** Looks up a pending device-auth record by user_code; null if not found. */
  getByUserCode: (userCode: string, scope: PersonScope) => Promise<OwnerDeviceAuthPendingRow | null> | OwnerDeviceAuthPendingRow | null;
  /** Writes an OAuth error envelope (`error` / `error_description`). */
  oauthError: (res: unknown, status: number, code: string, message: string) => unknown;
  /** Whether owner-session auth is enabled on this server instance. */
  ownerAuthEnabled: boolean;
  /** Reads the active owner session hash and credential revision from server state. */
  readOwnerAuthorizationFence: (
    req: RouteRequest
  ) => Promise<{ credentialRevision?: string | null; sessionIdHash?: string } | null>;
  /** Test seam for holding the request after authorization capture and before approval persistence. */
  beforeOwnerDeviceApproval?: () => Promise<void> | void;
  /** Human-readable display name for the provider (shown in page titles). */
  providerName: string;
  /** Renders a hidden CSRF input field for the given token. */
  renderCsrfField: (token: string) => string;
  /** CSRF enforcement middleware. */
  requireCsrf: MiddlewareFn;
  /** Owner-session enforcement middleware. */
  requireOwnerSession: MiddlewareFn;
  requireReadAuthority: MiddlewareFn;
  /** Attaches a trace-id header to the response. */
  setReferenceTraceId: (res: unknown, traceId: string) => void;
  /** Hosted-UI rendering helpers injected to avoid a direct .js import. */
  ui: HostedUiRenderer;
}

// ─── Route mount ─────────────────────────────────────────────────────────────

export function mountAsDeviceUi(app: AppLike, ctx: MountAsDeviceUiContext): void {
  // The code-entry form. It posts to /device/lookup with the CSRF token, so only a person's own click checks a
  // code: a page that a prefetch, a link preview or a crafted link opens shows this form and spends nothing.
  const sendCodeEntryPage = (
    req: RouteRequest,
    res: RouteResponse,
    userCode: string,
    notice?: { readonly message: string; readonly status: number }
  ): void => {
    const { ui } = ctx;
    const csrfToken = ctx.ensureCsrfToken(req, res);
    const body = [
      ui.renderPageIntro({
        lede: userCode
          ? "Check that this is the code your device shows, then continue."
          : "Enter the code shown on your device.",
        title: "Connect a device",
      }),
      notice ? `<p class="hosted-ui-error" role="alert">${ui.escapeHtml(notice.message)}</p>` : "",
      ui.renderEmptyState({
        form: {
          action: "/device/lookup",
          fields: [
            {
              autocomplete: "one-time-code",
              autofocus: true,
              label: "Code",
              name: "user_code",
              value: userCode,
            },
          ],
          hidden: [{ name: OWNER_CSRF_FIELD_NAME, value: csrfToken }],
          method: "POST",
          submitLabel: "Continue",
        },
      }),
    ].join("\n");
    res.status(notice?.status ?? 200).send(
      ui.renderHostedDocument({
        body,
        consoleStyle: true,
        providerName: ctx.providerName,
        title: "Connect a device",
      })
    );
  };

  const getHandler: RouteHandler = async (req, res): Promise<void> => {
    const userCode = typeof req.query?.user_code === "string" ? req.query.user_code : "";
    // A GET changes nothing and looks nothing up: no database read for the code, no place taken in the
    // owner's budget. The same page comes back for a right code, a wrong one and none, so the page is not a
    // way to test codes either. The code is checked when the owner submits the form (/device/lookup).
    sendCodeEntryPage(req, res, userCode);
  };

  const lookupHandler: RouteHandler = async (req, res): Promise<void> => {
    const { ui } = ctx;
    const userCode = typeof req.body?.user_code === "string" ? req.body.user_code : "";
    if (!userCode.trim()) {
      sendCodeEntryPage(req, res, "", { message: "Enter the code shown on your device.", status: 400 });
      return;
    }
    // Looking a code up checks it, so it shares the person's budget with approve and deny by code. The person
    // comes from the read authority, never from the form, and only that person's own requests can be found.
    const scope = ownPersonScope(req);
    const subjectId = scope.personId;
    const looked = await executeAsDeviceCodeLookup(
      { subjectId, userCode },
      { codeGuessBudget: ctx.deviceDecision.codeGuessBudget, getByUserCode: (code) => ctx.getByUserCode(code, scope) }
    );
    if (looked.outcome === "too_many_attempts") {
      replyDeviceError(req, res, ctx, 429, "too_many_attempts", "Too many wrong codes.", "lookup", looked.retryAfterSeconds);
      return;
    }
    if (looked.outcome !== "found") {
      sendCodeEntryPage(req, res, userCode, {
        message: "We could not find that code. Check it against your device and try again.",
        status: 404,
      });
      return;
    }
    const pending = looked.row;

    const registeredClient = await getRegisteredClient(pending.client_id).catch(() => null);
    const registeredName = registeredClient?.metadata.client_name;
    const appName = typeof registeredName === "string" && registeredName.trim() ? registeredName.trim() : "Unnamed app";
    const facts = ui.renderKeyValueList([
      { label: "App", value: appName },
      { html: `<span class="hosted-ui-code">${ui.escapeHtml(pending.user_code)}</span>`, label: "Code" },
      { label: "Expires", value: formatDeviceExpiry(pending.expires_at, deviceLanguage(req)) },
    ]);
    // RAISE-RULES 1: the raw app ID and the signed-in account ID stay reachable in one folded "Details".
    const detailRows = [{ html: `<code>${ui.escapeHtml(pending.client_id)}</code>`, label: "App ID" }];
    if (ctx.ownerAuthEnabled) {
      detailRows.push({ html: `<code>${ui.escapeHtml(subjectId)}</code>`, label: "Account ID" });
    }
    const appDetails = `<details class="hosted-ui-details"><summary>Details</summary>
${ui.renderKeyValueList(detailRows)}
</details>`;

    const ownerBlock = ui.renderKeyValueList([
      { label: "Owner subject", value: subjectId },
    ]);

    const csrfToken = ctx.ensureCsrfToken(req, res);
    const csrfField = ctx.renderCsrfField(csrfToken);
    const formOpen = `<form class="hosted-ui-surface" method="POST" action="/device/approve"
  data-surface="human" aria-label="Connect a device">
  ${csrfField}
  <input type="hidden" name="user_code" value="${ui.escapeHtml(pending.user_code)}" />
  ${facts}
  ${appDetails}
  ${ownerBlock}
  <p class="pdpp-body">Allowing this device lets it read and manage your data in DataConnect as you.</p>
  <div class="hosted-ui-actions">
    <button type="submit" class="hosted-ui-button" data-variant="primary">Allow this device</button>
    <button type="submit" class="hosted-ui-button" formaction="/device/deny">${approvalLabels.deny}</button>
  </div>
</form>`;

    const body = [
      ui.renderPageIntro({
        lede: "Allow only if you started this on a device you trust.",
        title: "Connect a device",
      }),
      formOpen,
    ].join("\n");

    res.send(
      ui.renderHostedDocument({
        body,
        consoleStyle: true,
        providerName: ctx.providerName,
        title: "Connect a device",
      })
    );
  };

  // Device approve/deny decision semantics (approval_id → user_code
  // resolution behind the owner-session + CSRF gate, store call, error
  // mapping) live in the canonical `as.device.decision` operation
  // (operations/as-device-decision). The host adapter owns owner-session
  // + CSRF enforcement, subject-id resolution, and the hosted-UI HTML
  // result rendering.
  const approveHandler: RouteHandler = async (req, res): Promise<void> => {
    const { ui } = ctx;
    // The person comes from the read authority (the session's person, or with sign-in off the install's only
    // person), never from the form. Their code-guess budget is theirs alone (`budgetKey`).
    const scope = ownPersonScope(req);
    const subjectId = scope.personId;
    if (refusesOtherSubject(req, res, ctx, subjectId, "approve")) return;
    const authorizationFence = ctx.ownerAuthEnabled ? await ctx.readOwnerAuthorizationFence(req) : null;
    if (ctx.ownerAuthEnabled && !authorizationFence) {
      replyDeviceError(
        req,
        res,
        ctx,
        401,
        "owner_session_required",
        "Sign in again to approve device access.",
        "approve"
      );
      return;
    }
    await ctx.beforeOwnerDeviceApproval?.();
    const outcome = await executeAsDeviceDecision(
      {
        action: "approve",
        ...(authorizationFence === null ? {} : { authorizationFence }),
        approvalId: req.body?.approval_id as string | null | undefined,
        budgetKey: subjectId,
        person: scope,
        userCode: req.body?.user_code as string | null | undefined,
      },
      { ...ctx.deviceDecision, getByApprovalId: (id) => ctx.deviceDecision.getByApprovalId(id, scope) }
    );
    if (outcome.outcome === "success") {
      res.send(
        ui.renderHostedDocument({
          body: [
            ui.renderPageIntro({ title: "Connect a device" }),
            ui.renderSurface({
              children: ui.renderResultState({
                body: "Your device can finish signing in.",
                title: "Approved",
                tone: "neutral",
              }),
              surface: "human",
            }),
          ].join("\n"),
          consoleStyle: true,
          providerName: ctx.providerName,
          title: "Connect a device",
        })
      );
      return;
    }
    if (outcome.requestId) {
      res.setHeader("Request-Id", outcome.requestId);
    }
    if (outcome.traceId) {
      ctx.setReferenceTraceId(res, outcome.traceId);
    }
    replyDeviceError(
      req,
      res,
      ctx,
      outcome.status,
      outcome.errorCode,
      outcome.errorMessage,
      "approve",
      outcome.retryAfterSeconds
    );
  };

  const denyHandler: RouteHandler = async (req, res): Promise<void> => {
    const { ui } = ctx;
    // The person comes from the read authority (the session's person, or with sign-in off the install's only
    // person), never from the form. Their code-guess budget is theirs alone (`budgetKey`).
    const scope = ownPersonScope(req);
    const subjectId = scope.personId;
    if (refusesOtherSubject(req, res, ctx, subjectId, "deny")) return;
    const outcome = await executeAsDeviceDecision(
      {
        action: "deny",
        approvalId: req.body?.approval_id as string | null | undefined,
        budgetKey: subjectId,
        person: scope,
        userCode: req.body?.user_code as string | null | undefined,
      },
      { ...ctx.deviceDecision, getByApprovalId: (id) => ctx.deviceDecision.getByApprovalId(id, scope) }
    );
    if (outcome.outcome === "success") {
      res.send(
        ui.renderHostedDocument({
          body: [
            ui.renderPageIntro({ title: "Connect a device" }),
            ui.renderSurface({
              children: ui.renderResultState({
                body: "The request was denied. You can return to your device.",
                title: "Denied",
                tone: "neutral",
              }),
            }),
          ].join("\n"),
          consoleStyle: true,
          providerName: ctx.providerName,
          title: "Connect a device",
        })
      );
      return;
    }
    if (outcome.requestId) {
      res.setHeader("Request-Id", outcome.requestId);
    }
    if (outcome.traceId) {
      ctx.setReferenceTraceId(res, outcome.traceId);
    }
    replyDeviceError(
      req,
      res,
      ctx,
      outcome.status,
      outcome.errorCode,
      outcome.errorMessage,
      "deny",
      outcome.retryAfterSeconds
    );
  };

  // One step for the console's own sign-in: the bearer comes back, or nothing
  // does, and the request the AS records for it is never pending. Same session,
  // fence and subject as /device/approve.
  const ownerBearerHandler: RouteHandler = async (req, res): Promise<void> => {
    // The person comes from the session, never from the request: no `subject_id`
    // is accepted, so a body naming one is refused below.
    const scope = ownPersonScope(req);
    const authorizationFence = ctx.ownerAuthEnabled ? await ctx.readOwnerAuthorizationFence(req) : null;
    if (ctx.ownerAuthEnabled && !authorizationFence?.sessionIdHash) {
      ctx.oauthError(res, 401, "owner_session_required", "Sign in again to issue an owner bearer.");
      return;
    }
    // The bearer's client, subject and lifetime are fixed server-side; a body
    // asking for anything else (a scope, another client's terms) is refused.
    const asked = Object.keys(req.body ?? {}).filter((key) => key !== "client_id");
    if (asked.length > 0) {
      ctx.oauthError(res, 400, "invalid_request", `Unsupported parameter: ${asked[0]}`);
      return;
    }
    const configuredProof = process.env[CONSOLE_BEARER_PROOF_ENV];
    const proof = req.headers?.[CONSOLE_BEARER_PROOF_HEADER];
    const internalConsole = typeof configuredProof === "string" && /^[0-9a-f]{64}$/u.test(configuredProof) &&
      typeof proof === "string" && /^[0-9a-f]{64}$/u.test(proof) &&
      timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(configuredProof, "hex"));
    try {
      const bearer = await ctx.issueFirstPartyBearer(
        String(req.body?.client_id ?? ""),
        scope,
        authorizationFence ?? undefined,
        internalConsole
      );
      res.setHeader("Content-Type", "application/json");
      res.status(200).send(JSON.stringify(bearer));
    } catch (err) {
      const { code, message } = err as { code?: string; message?: string };
      ctx.oauthError(res, code === "approval_conflict" ? 409 : 400, code || "invalid_request", message || "Rejected");
    }
  };

  app.get("/device", ctx.requireOwnerSession as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.requireReadAuthority, getHandler);
  app.post(
    "/device/lookup",
    ctx.requireOwnerSession as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.requireReadAuthority,
    ctx.requireCsrf as RouteArg<RouteHandler | MiddlewareFn>,
    lookupHandler
  );
  app.post(
    "/device/approve",
    ctx.requireOwnerSession as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.requireReadAuthority,
    ctx.requireCsrf as RouteArg<RouteHandler | MiddlewareFn>,
    approveHandler
  );
  app.post(
    "/device/deny",
    ctx.requireOwnerSession as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.requireReadAuthority,
    ctx.requireCsrf as RouteArg<RouteHandler | MiddlewareFn>,
    denyHandler
  );
  app.post(
    "/oauth/owner_bearer",
    ctx.requireOwnerSession as RouteArg<RouteHandler | MiddlewareFn>,
    ctx.requireReadAuthority,
    ctx.requireCsrf as RouteArg<RouteHandler | MiddlewareFn>,
    ownerBearerHandler
  );
}
