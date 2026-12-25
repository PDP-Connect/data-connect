// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { labelOwnerSession } from "@pdpp/display";
import { NEW_PASSWORD_TOO_SHORT } from "@pdpp/display/new-password";

/**
 * Reference-only owner-auth placeholder.
 *
 * This module adds a minimal local-only session gate in front of the
 * reference approval UIs (`/consent*`, `/device*`). It is intentionally
 * narrow:
 *
 *   - enabled when an environment password or app-managed verifier is present
 *   - single-password, single-owner model
 *   - no user table or external IdP; app-managed passwords change in Settings
 *   - opaque session cookie with a server-side validation seam
 *
 * It is NOT a PDPP protocol surface. It is NOT a full owner-authentication
 * product. See
 * `openspec/changes/reference-implementation-program/design-notes/owner-auth-placeholder-open-question-2026-04-22.md`
 * for scope and rationale.
 */
import crypto from "node:crypto";
import { DATACONNECT_PRODUCT_IDENTITY } from "../vendor/brand-react/src/product-identity.ts";
import {
  escapeHtml as hostedEscape,
  readHostedThemeChoiceFromCookieHeader,
  renderActionRow,
  renderHostedDocument,
  renderKeyValueList,
  renderPageIntro,
  renderResultState,
  renderSurface,
} from "./hosted-ui.ts";
import { instanceProofMessage, thisComputerProofMessage, type InstanceIdentity, type ObservedConsole } from "./instance-identity.ts";
import { questionFromThisComputer } from "./this-computer-question.ts";
import {
  createDesktopPairingStore,
  DESKTOP_PAIRING_SESSION_TTL_SECONDS,
  DESKTOP_PAIRING_TTL_SECONDS,
  sanitizeDesktopPairingLabel,
  type DesktopPairingStore,
} from "./owner-desktop-pairing.ts";
import {
  buildOwnerCsrfClearCookie,
  buildOwnerCsrfSetCookie,
  generateOwnerCsrfSecret,
  issueOwnerCsrfToken,
  OWNER_CSRF_COOKIE_NAME,
  OWNER_CSRF_FIELD_NAME,
  type OwnerCsrfSecret,
  readCsrfTokenFromCookieHeader,
  renderCsrfHiddenField,
  validateOwnerCsrfPair,
  verifyOwnerCsrfToken,
} from "./owner-csrf.ts";
import {
  createOwnerLoginRateLimiter,
  type OwnerLoginAttempt,
  type OwnerLoginRateLimitConfig,
  type OwnerLoginRateLimitRequest,
} from "./owner-login-rate-limit.ts";
import {
  createOwnerSessionController,
  OWNER_SESSION_COOKIE_NAME,
  OWNER_SESSION_DEFAULT_SUBJECT_ID,
  parseCookieHeader,
  type OwnerSessionController,
  type OwnerSessionPayload,
  type OwnerSessionIssueMetadata,
  type OwnerSessionRecord,
  type OwnerSessionStore,
  type OwnerSessionSameSite,
} from "./owner-session.ts";
import { OWNER_SESSION_ABSOLUTE_MAX_SECONDS } from "./owner-session-constants.ts";
import { requestArrivedWhileReachableFromOutside } from "./request-locality.ts";
import { attachOwnerProviderRoutes } from "./owner-provider-routes.ts";
import { continueWithService } from "./sign-in-service-words.ts";
import { providerPasswordFence, readOidcConfig } from "./stores/people-oidc-store.ts";
import { adminName, FORGOT_PASSWORD_WORDS } from "./forgot-password-words.ts";
import { attachPeopleRoutes, type EndLeaverAccess, passwordKeptByDataConnect, type PeopleRouteApp } from "./owner-people-routes.ts";
import { type KnownBrowser, knownBrowserCookie, readKnownBrowser } from "./known-browser.ts";
import { signInHelpDeviceCookie } from "./people-sign-in-help.ts";
import { cookieIsSecure, isSecureRequest } from "./secure-cookie.ts";
import { openInstanceSession, readOpenPersonRole as readOpenPersonRoleOf, type ReadAuthority } from "./read-authority.ts";
import { isBlockedOwnerPassword, OWNER_PASSWORD_TOO_COMMON_MESSAGE } from "./owner-password-blocklist.ts";
import {
  createOwnerPasswordVerifier,
  OWNER_PASSWORD_MIN_LENGTH,
  verifyOwnerPassword,
  type OwnerPasswordVerifier,
} from "./owner-password-verifier.ts";
import { readPersonSignInState, readPersonVerifierRevision, type OwnerPasswordVerifierStore, type SignInPerson } from "./stores/owner-password-verifier-store.ts";
import type { OwnerPasswordCheckResult } from "./owner-password-check.ts";
import {
  createPeopleStore,
  isActivePerson,
  isLiveAdmin,
  foundAtPasswordSignIn,
  type PeopleStore,
  type PersonRecord,
  personDisplayName,
  signInNameRequiredFor,
} from "./stores/people-store.ts";
import { OWNER_BEARER_CACHE_ID_HEADER } from "./owner-session-constants.ts";
import { getOwnerSessionStore, isCurrentConsoleBearer } from "./stores/owner-session-store.ts";
import { revokeWebPushForSignedOutSession } from "./web-push-notifications.ts";

const DEFAULT_RETURN_TO = "/owner/login";
/** The sign-in page waits this long for the provider's settings, then shows the password form alone. */
const PROVIDER_LOOKUP_MS = 1500;

// Minimal structural interfaces for the Express request/response surface
// actually used inside this module. We don't import express's type tree
// because this module is also driven by tests that fabricate a tiny
// request shim — keeping the contract local keeps the coupling honest.

type AuthRequestHeaders = {
  readonly accept?: string;
  readonly cookie?: string;
  readonly host?: string;
  readonly referer?: string;
  readonly referrer?: string;
  readonly "content-type"?: string;
  readonly "x-forwarded-proto"?: string;
  readonly "user-agent"?: string;
  readonly "x-pdpp-owner-session-label"?: string;
  readonly [OWNER_BEARER_CACHE_ID_HEADER]?: string;
};

interface AuthRequest {
  readonly body?: Record<string, unknown>;
  readonly connection?: { readonly remoteAddress?: string };
  readonly headers: AuthRequestHeaders;
  readonly ip?: string;
  readonly method?: string;
  readonly originalUrl?: string;
  ownerSession?: OwnerSessionPayload;
  readAuthority?: ReadAuthority;
  readonly query?: Record<string, unknown>;
  readonly params?: Record<string, string | undefined>;
  readonly secure?: boolean;
  readonly socket?: { readonly remoteAddress?: string };
  readonly url?: string;
}

interface AuthResponse {
  end: () => void;
  getHeader?: (name: string) => unknown;
  json: (body: Record<string, unknown>) => AuthResponse;
  redirect: (url: string) => void;
  send: (body: string) => AuthResponse;
  sendNotFound: () => AuthResponse;
  setHeader: (name: string, value: string | string[]) => AuthResponse;
  status: (code: number) => AuthResponse;
}

type AuthNextFunction = () => void;

type AuthAppLike = PeopleRouteApp<AuthRequest, AuthResponse>;

interface LoginPageOptions {
  /** True once several people share the install: the page then asks for a sign-in name too. */
  askSignInName?: boolean;
  providerSignInLabel?: string;
  /** The page asked for the password form without reading the provider's settings; offer the way back to the provider. */
  providerLinkBack?: boolean;
  /** The person chose "Use a password instead", so the password form shows beside the provider button. */
  passwordRequested?: boolean;
  credentialSource: OwnerCredentialSource;
  csrfToken: string;
  error: string | null;
  providerName: string;
  returnTo: string;
  signInName?: string;
  themeChoice?: string;
}

interface DisabledPageOptions {
  providerName: string;
  themeChoice?: string;
}

interface SignedInPageOptions {
  csrfToken: string;
  providerName: string;
  subjectId: string;
  themeChoice?: string;
}

/**
 * Who supplies the owner password: "env" is an operator's
 * `PDPP_OWNER_PASSWORD`, "desktop" is the DataConnect desktop keychain
 * (delivered through the same variable), "app" is a verifier stored by
 * `/setup` or a password change. "provider" is a person who has no password
 * of their own and signs in only through the install's sign-in provider; they
 * can add one (`/owner/provider/password`). "disabled" is no password at all.
 */
export type OwnerCredentialSource = "app" | "env" | "desktop" | "provider" | "disabled";

export interface OwnerAuthPlaceholderOptions {
  hasOtherPersonPassword?: boolean;
  onPersonAccessChanged?: (subjectId: string, action: import("./stores/people-store.ts").PersonAccessAction) => void;
  onPersonAdminAccessLost?: (subjectId: string) => Promise<void>;
  onSessionSignedOut?: (subjectId: string, sessionIdHash: string) => Promise<void>;
  /** Ends a leaver's permissions before they are removed; without it nobody can leave. */
  endLeaverAccess?: EndLeaverAccess;
  /**
   * When owner auth is DISABLED (no password), this controls whether
   * `requireOwnerSession` falls through to the open local-dev behavior
   * (`true`, the historical default) or fails closed with a 401 / login
   * redirect (`false`). The host computes this from the owner-exposure
   * posture: it is `true` only in a local-dev (loopback) posture, and `false`
   * on any internet-facing deployment. Security audit S-1: an unset password
   * must never silently open the owner control plane on a hosted surface.
   * Defaults to `true` to preserve the password-optional convenience for the
   * unit-test fixtures that construct this directly without a posture.
   */
  allowUnauthenticatedWhenDisabled?: boolean;
  /**
   * Whether a request is proven to come from the device the server runs on.
   * With owner auth off, only such a request is admitted as the owner: a
   * request through a tunnel, or from a page that points its own host name at
   * this machine, is refused. Defaults to "no request is", so wiring that
   * leaves it out admits nobody as the owner rather than everybody.
   */
  isFromThisDevice?: (req: AuthRequest) => boolean;
  /**
   * Optional explicit CSRF HMAC secret. Defaults to a fresh random
   * 32-byte buffer minted per process. The default is the right
   * answer for almost everyone — explicit override exists only for
   * tests, deterministic fixtures, and the rare deployment that needs
   * a stable secret across restarts. Operators SHALL NOT set this to
   * a password-derived value.
   */
  csrfSecret?: OwnerCsrfSecret | null;
  forceSecureCookies?: boolean;
  /**
   * Login-attempt throttling config for `POST /owner/login`. Pass `false` to
   * disable throttling entirely (test fixtures only — every real deployment
   * should keep the default). See `owner-login-rate-limit.ts` for the
   * research-grounded design (time-boxed, self-clearing, local/remote split).
   */
  loginRateLimit?: OwnerLoginRateLimitConfig | false;
  password?: string | null;
  /**
   * The DataConnect desktop supplies `password` from its keychain
   * (`ownerPasswordManagedByDesktop`). The source is then "desktop", and
   * `/owner/password/change` points the owner to DataConnect Settings
   * instead of to an environment variable they never set.
   */
  passwordManagedByDesktop?: boolean;
  passwordVerifier?: OwnerPasswordVerifier | null;
  providerName?: string;
  /**
   * Resolves this server's canonical public origin for a request, the same way
   * OAuth metadata does (never from an untrusted Host header on a hosted
   * server). The desktop-pairing routes are mounted only when the host
   * supplies it.
   */
  resolvePublicOrigin?: (req: AuthRequest) => string;
  hasActiveHouseholdProvider?: boolean;
  householdProviderOrigin?: { configured: string; request: (req: AuthRequest) => string };
  /** Reads the active provider's button label. Defaults to the stored settings; tests replace it. */
  readProviderLabel?: () => Promise<string | undefined>;
  /** The authorize request behind a pending approval, as a path, or null when this person has none by that id. */
  resumeApproval?: (challengeId: string, person: PersonRecord) => Promise<string | null>;
  /** Whether an outside address was configured for invitation links. */
  hasOutsideAddress?: boolean;
  /**
   * This server's Ed25519 identity. Required: invitation links and (with
   * `resolvePublicOrigin`) desktop pairing are made from it, so a server
   * that cannot give one must not boot. `startServer` loads it before it
   * builds this.
   */
  instanceIdentity: () => InstanceIdentity;
  /** This server's own console as it answers now, or null (`reachability/desktop-host.ts`). */
  observeConsole?: (() => Promise<ObservedConsole | null>) | undefined;
  /** Whether this server offers the file for Claude's desktop app now (the early feature of that name). */
  offersClaudeDesktop?: (() => Promise<boolean>) | undefined;
  sameSite?: OwnerSessionSameSite;
  sessionTtlSeconds?: number;
  subjectId?: string | null;
  sessionStore?: OwnerSessionStore | null;
  passwordVerifierStore?: OwnerPasswordVerifierStore | null;
  peopleStore?: PeopleStore | null;
}

export interface OwnerAuthPlaceholder {
  attachRoutes: (app: AuthAppLike) => void;
  readonly csrfCookieName: string;
  readonly csrfFieldName: string;
  readonly enabled: boolean;
  /** Install the verifier after a successful first-run claim. */
  setPasswordVerifier: (verifier: OwnerPasswordVerifier) => void;
  ensureCsrfToken: (req: AuthRequest, res: AuthResponse) => string;
  /** Watch a successful logout for this session; callers remove the listener on disconnect. */
  onSessionLogout: (req: AuthRequest, listener: () => void) => () => void;
  /** Whether the stored session (by id hash) is still live: not revoked, not expired. Does not extend it. */
  ownerSessionIsLive: (idHash: string) => Promise<boolean>;
  /**
   * Soft session reader — returns the validated owner session payload when
   * the request carries one, or null when it doesn't. Unlike
   * `requireOwnerSession`, this never sends a response. Use from routes that
   * accept anonymous traffic but want to behave differently when an owner
   * happens to be signed in (e.g. `/oauth/register` stamping
   * `issuer_subject_id`).
   */
  readOwnerSession: (req: AuthRequest) => Promise<OwnerSessionPayload | null>;
  verifyCurrentPassword: (req: AuthRequest, person: PersonRecord, password: string) => Promise<OwnerPasswordCheckResult>;
  readOwnerSessionIdHash: (req: AuthRequest) => Promise<string | null>;
  readOwnerAuthorizationFence: (
    req: AuthRequest
  ) => Promise<{ credentialRevision?: string | null; sessionIdHash?: string } | null>;
  renderCsrfField: (token: string) => string;
  requireCookieMutationCsrf: (req: AuthRequest, res: AuthResponse, next: AuthNextFunction) => void;
  requireCsrf: (req: AuthRequest, res: AuthResponse, next: AuthNextFunction) => void;
  requireOwnerSession: (req: AuthRequest, res: AuthResponse, next: AuthNextFunction) => Promise<void>;
  readonly subjectId: string;
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function wantsHtml(req: AuthRequest): boolean {
  // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
  const accept = req.headers.accept;
  if (typeof accept !== "string") {
    return false;
  }
  // Accept headers from browsers always include text/html; API clients
  // typically send application/json or */* without text/html.
  return accept.includes("text/html");
}

function renderLoginPage({
  askSignInName = false,
  error,
  returnTo,
  csrfToken,
  signInName = "",
  themeChoice,
  credentialSource,
  providerSignInLabel,
  providerLinkBack = false,
  passwordRequested = false,
}: LoginPageOptions): string {
  const safeReturnTo = typeof returnTo === "string" ? returnTo : "";
  if (error === "provider_invite_required") {
    // Nobody is named here, and the provider's account is not a mistake to fix with a form:
    // say what is true, and offer the one thing that can help.
    return renderHostedDocument({
      body: [
        renderPageIntro({
          lede: `Ask ${adminName()} for an invite.`,
          title: "You don’t have a DataConnect here yet.",
        }),
        `<form class="hosted-ui-surface" method="POST" action="/owner/provider/login">
      ${renderCsrfHiddenField(csrfToken)}
      <input type="hidden" name="return_to" value="${hostedEscape(safeReturnTo)}" />
      <button type="submit" class="hosted-ui-button" data-variant="primary" name="choose_account" value="1">Use a different account</button>
    </form>`,
      ].join("\n"),
      consoleStyle: true,
      providerName: DATACONNECT_PRODUCT_IDENTITY.name,
      themeChoice,
      title: "DataConnect — Sign in",
    });
  }
  const errorBlock = error
    ? `<div class="hosted-ui-error" role="alert">${hostedEscape(loginErrorCopy(error))}</div>`
    : "";
  const providerFailure =
    error === "provider_person_unavailable" || error === "provider_login_incomplete";
  // The Forgot password page decides which ways back in can work; this line only leads there.
  const severalForgotLine = `${FORGOT_PASSWORD_WORDS.title} <a href="/owner/recover">${FORGOT_PASSWORD_WORDS.seeWaysBackIn}</a>. ${FORGOT_PASSWORD_WORDS.needInvite}`;
  const form = `<form class="hosted-ui-surface" method="POST" action="/owner/login" data-surface="human" aria-label="Sign in to DataConnect">
  ${renderCsrfHiddenField(csrfToken)}
  <input type="hidden" name="return_to" value="${hostedEscape(safeReturnTo)}" />
  ${
    askSignInName
      ? `<div class="hosted-ui-field">
    <label for="hosted-ui-sign-in-name">Sign-in name</label>
    <input id="hosted-ui-sign-in-name" type="text" name="signInName" value="${hostedEscape(signInName)}" autofocus autocapitalize="none" autocomplete="username" required />
  </div>`
      : ""
  }
  <div class="hosted-ui-field">
    <label for="hosted-ui-password">Password</label>
    <input id="hosted-ui-password" type="password" name="password" ${askSignInName ? "" : "autofocus "}autocomplete="current-password" required />
    ${providerFailure ? "" : errorBlock}
    ${askSignInName ? "" : `<p class="hosted-ui-muted">${credentialSource === "desktop"
      ? FORGOT_PASSWORD_WORDS.desktop
      : credentialSource === "app"
        ? `${FORGOT_PASSWORD_WORDS.forgotIt} <a href="/owner/recover">${FORGOT_PASSWORD_WORDS.seeWaysBackIn}</a>`
        : `${FORGOT_PASSWORD_WORDS.environment} <a href="/owner/recover">${FORGOT_PASSWORD_WORDS.seeWaysBackIn}</a>`}</p>`}
  </div>
  <div class="hosted-ui-actions">
    <button type="submit" class="hosted-ui-button" data-variant="primary">Sign in</button>
  </div>
  ${askSignInName ? `<p class="pdpp-body">${severalForgotLine}</p>` : ""}
</form>`;

  // With a sign-in service on, the page leads with it. The password form shows
  // when the person asks for it and after any failure, so a password always works.
  const showPassword = !providerSignInLabel || passwordRequested || error !== null;
  const passwordHref = `/owner/login?method=password${safeReturnTo ? `&return_to=${encodeURIComponent(safeReturnTo)}` : ""}`;
  const body = [
    renderPageIntro({
      lede: providerSignInLabel ? "" : "Use your password to continue.",
      title: "Sign in to DataConnect",
    }),
    providerFailure ? errorBlock : "",
    providerSignInLabel ? `<form class="hosted-ui-surface" method="POST" action="/owner/provider/login">
      ${renderCsrfHiddenField(csrfToken)}
      <input type="hidden" name="return_to" value="${hostedEscape(safeReturnTo)}" />
      <button type="submit" class="hosted-ui-button" data-variant="primary">${hostedEscape(continueWithService(providerSignInLabel))}</button>
      ${showPassword ? "" : `<p class="pdpp-body"><a href="${hostedEscape(passwordHref)}">Use a password instead</a></p>`}
    </form>` : "",
    !providerSignInLabel && passwordRequested && providerLinkBack
      ? `<p class="pdpp-body"><a href="${hostedEscape(`/owner/login${safeReturnTo ? `?return_to=${encodeURIComponent(safeReturnTo)}` : ""}`)}">Use your sign-in service instead</a></p>`
      : "",
    showPassword ? form : `<details class="hosted-ui-details"><summary>Help signing in</summary><p class="pdpp-body">${severalForgotLine}</p></details>`,
  ].join("\n");

  return renderHostedDocument({
    body,
    consoleStyle: true,
    providerName: DATACONNECT_PRODUCT_IDENTITY.name,
    themeChoice,
    title: "DataConnect — Sign in",
  });
}

function loginErrorCopy(error: string): string {
  if (error.startsWith(TOO_MANY_ATTEMPTS)) {
    return error;
  }
  switch (error) {
    case "provider_person_unavailable":
      return "This sign-in isn’t available. Try a different sign-in, or use your password.";
    case "provider_login_incomplete":
      return "The sign-in service didn’t finish. Try again, or use your password.";
    case "Incorrect password.":
      return "That password did not work.";
    case "Session expired or form replay detected. Please try again.":
      return "This sign-in form has expired. Please try again.";
    case "The password changed during sign-in. Try again with the current password.":
      return "Your password changed. Try again with the current one.";
    default:
      return "Sign-in did not work. Please try again.";
  }
}

/** The place on the sign-in-off page that says how to turn sign-in on; the console links to it. */
export const TURN_ON_SIGN_IN_ANCHOR = "turn-on-sign-in";

function renderOwnerAuthDisabledPage({ themeChoice }: DisabledPageOptions): string {
  const body = [
    renderPageIntro({
      lede: "A password is not set. You can continue without signing in.",
      title: "DataConnect",
    }),
    renderSurface({
      ariaLabel: "Sign-in status",
      children: renderResultState({
        body: "You can connect a device here. Access requests from apps arrive as links.",
        title: "You can continue",
        tone: "neutral",
      }),
      surface: "human",
    }),
    renderActionRow([{ href: "/device", label: "Connect a device", variant: "primary" }]),
    // Settings links here to say how to turn sign-in on, so that instruction is not folded.
    `<p id="${TURN_ON_SIGN_IN_ANCHOR}">To turn on sign-in, set <code>PDPP_OWNER_PASSWORD=&lt;password&gt;</code> where this server runs, then restart it.</p>`,
    // RAISE-RULES 1: technical facts move into a folded "Details"; they are not deleted.
    `<details class="hosted-ui-details"><summary>Details</summary>
${renderKeyValueList([
  { label: "Current mode", value: "Open local-dev approval UI" },
  { html: "<code>PDPP_OWNER_PASSWORD=&lt;password&gt;</code>", label: "Enable sign-in" },
  { label: "Protected when enabled", value: "/consent*, /device*, /owner/login" },
  { label: "Consent pages", value: "Reached from a pending request authorization_url / request_uri flow" },
])}
</details>`,
  ].join("\n");

  return renderHostedDocument({
    body,
    consoleStyle: true,
    providerName: DATACONNECT_PRODUCT_IDENTITY.name,
    themeChoice,
    title: "DataConnect",
  });
}

function renderSignedInOwnerPage({ csrfToken, subjectId, themeChoice }: SignedInPageOptions): string {
  const body = [
    renderPageIntro({
      lede: "You are signed in.",
      title: "DataConnect",
    }),
    renderSurface({
      ariaLabel: "Sign-in status",
      children: [
        renderResultState({
          body: "You can connect a device here or open an access request from an app.",
          footnote: "Sign out when you finish on a shared computer.",
          title: "Signed in",
          tone: "neutral",
        }),
      ].join("\n"),
      surface: "human",
    }),
    renderActionRow([
      {
        href: "/",
        label: "Open DataConnect",
        variant: "primary",
      },
      { href: "/device", label: "Connect a device" },
      {
        action: "/owner/logout",
        hidden: [{ name: OWNER_CSRF_FIELD_NAME, value: csrfToken }],
        label: "Sign out",
      },
    ]),
    // RAISE-RULES 1: the account ID stays reachable in a folded "Details".
    `<details class="hosted-ui-details"><summary>Details</summary>
${renderKeyValueList([{ html: `<code>${hostedEscape(subjectId)}</code>`, label: "Account ID" }])}
</details>`,
  ].join("\n");

  return renderHostedDocument({
    body,
    consoleStyle: true,
    providerName: DATACONNECT_PRODUCT_IDENTITY.name,
    themeChoice,
    title: "DataConnect",
  });
}

function pickReferrerHeader(headers: AuthRequestHeaders): string {
  if (typeof headers.referer === "string") {
    return headers.referer;
  }
  if (typeof headers.referrer === "string") {
    return headers.referrer;
  }
  return "";
}

// ASCII control chars (U+0000..U+001F) and DEL (U+007F) are intentionally
// disallowed in `return_to` so the placeholder can't be abused as an open
// redirect. We do the check with charCodeAt instead of a regex to avoid
// Biome's noControlCharactersInRegex lint (the rule is about accidental
// inclusion; this is an intentional security sanitizer).
function containsControlCharacter(value: string): boolean {
  // biome-ignore lint/style/noIncrementDecrement: The explicit counter update preserves this loop’s evaluation order.
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Normalize a `return_to` form/query parameter to a same-origin path. We
 * reject anything that looks like an absolute URL or protocol-relative URL
 * so the placeholder cannot be abused as an open redirect.
 */
function sanitizeReturnTo(input: unknown): string {
  if (typeof input !== "string" || !input) {
    return DEFAULT_RETURN_TO;
  }
  // Must start with a single '/' and not '//' (protocol-relative) and not contain \\.
  if (!isSafeReturnToPath(input)) {
    return DEFAULT_RETURN_TO;
  }
  return input;
}

function isSafeReturnToPath(input: string): boolean {
  return input.startsWith("/") && !input.startsWith("//") && !input.includes("\\") && !containsControlCharacter(input);
}

function deriveRequestOrigin(req: AuthRequest): string | null {
  const host = typeof req.headers.host === "string" ? req.headers.host : "";
  if (!host) {
    return null;
  }
  return `${isSecureRequest(req) ? "https" : "http"}://${host}`;
}

function deriveReturnToFromRequest(req: AuthRequest): string {
  const originalUrl = sanitizeReturnTo(req.originalUrl || req.url || DEFAULT_RETURN_TO);
  if (req.method === "GET" || req.method === "HEAD") {
    return originalUrl;
  }

  const referrer = pickReferrerHeader(req.headers);
  if (!referrer) {
    return originalUrl;
  }

  return deriveReturnToFromReferrer(req, originalUrl, referrer);
}

function deriveReturnToFromReferrer(req: AuthRequest, originalUrl: string, referrer: string): string {
  try {
    const referrerUrl = new URL(referrer);
    const currentOrigin = deriveRequestOrigin(req);
    if (!currentOrigin || referrerUrl.origin !== currentOrigin) {
      return originalUrl;
    }
    return sanitizeReturnTo(`${referrerUrl.pathname || "/"}${referrerUrl.search || ""}${referrerUrl.hash || ""}`);
  } catch {
    return originalUrl;
  }
}

function readReturnToFromQuery(req: AuthRequest): string {
  const raw = req.query?.return_to;
  return sanitizeReturnTo(typeof raw === "string" ? raw : "");
}

function readReturnToFromBodyOrQuery(req: AuthRequest): string {
  const bodyReturnTo = req.body && typeof req.body.return_to === "string" ? req.body.return_to : "";
  if (bodyReturnTo) {
    return sanitizeReturnTo(bodyReturnTo);
  }
  return readReturnToFromQuery(req);
}

type SignInProof = Pick<OwnerSessionIssueMetadata, "credentialRevision" | "providerProof">;

interface SessionHelpers {
  clearSession: (res: AuthResponse, req: AuthRequest) => void;
  issueSession: (res: AuthResponse, req: AuthRequest, subjectId: string, proof?: SignInProof) => Promise<boolean>;
  issueToken: (
    req: AuthRequest,
    label: string,
    ttlSeconds: number,
    subjectId: string
  ) => ReturnType<OwnerSessionController["issueSessionToken"]>;
  readSession: (req: AuthRequest) => Promise<OwnerSessionPayload | null>;
  readSessionRecord: (req: AuthRequest) => Promise<OwnerSessionRecord | null>;
  liveSessionSubject: (idHash: string) => Promise<string | null>;
  revokeSessionId: (sessionId: string) => Promise<boolean>;
  revokeSession: (req: AuthRequest) => Promise<boolean>;
  listSessions: (req: AuthRequest, subjectId: string) => ReturnType<OwnerSessionController["listSessions"]>;
  revokeSessionByPublicId: (subjectId: string, publicId: string) => Promise<boolean>;
  revokeOtherSessions: (req: AuthRequest, subjectId: string) => Promise<void>;
  revokeAllSessions: (subjectId: string) => Promise<void>;
  listOwnerBearers: (subjectId: string) => ReturnType<OwnerSessionController["listOwnerBearers"]>;
  revokeOwnerBearer: (subjectId: string, publicId: string) => Promise<boolean>;
}

function appendSetCookie(res: AuthResponse, value: string): void {
  // Preserve any prior Set-Cookie headers (we may set both the session
  // cookie and the CSRF cookie on the same response). `res.setHeader`
  // overwrites; passing an array preserves all values for Node/Express.
  const existing = typeof res.getHeader === "function" ? res.getHeader("Set-Cookie") : undefined;
  if (Array.isArray(existing)) {
    res.setHeader("Set-Cookie", [...existing.map(String), value]);
    return;
  }
  if (typeof existing === "string" && existing) {
    res.setHeader("Set-Cookie", [existing, value]);
    return;
  }
  res.setHeader("Set-Cookie", value);
}

function buildSessionHelpers(controller: OwnerSessionController): SessionHelpers {
  return {
    clearSession(res: AuthResponse, req: AuthRequest): void {
      appendSetCookie(res, controller.clearSessionCookieHeader({ secure: cookieIsSecure(req) }));
    },
    async issueSession(
      res: AuthResponse,
      req: AuthRequest,
      subjectId: string,
      proof?: SignInProof
    ): Promise<boolean> {
      const requestedLabel = req.headers["x-pdpp-owner-session-label"]?.trim();
      const desktopSession = requestedLabel?.toLowerCase() === "this computer";
      const ipAddress = req.ip ?? req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? null;
      const userAgent = req.headers["user-agent"] ?? null;
      const cookieHeader = await controller.issueSessionCookieHeader(
        { secure: cookieIsSecure(req) },
        {
          ...proof,
          subjectId,
          deviceKey: desktopSession ? "desktop-shell" : null,
          ipAddress,
          label: desktopSession ? "This computer" : labelOwnerSession(userAgent),
          userAgent,
      }
      );
      if (!cookieHeader) return false;
      appendSetCookie(res, cookieHeader);
      return true;
    },
    issueToken(req: AuthRequest, label: string, ttlSeconds: number, subjectId: string) {
      return controller.issueSessionToken(
        {
          subjectId,
          ipAddress: req.ip ?? req.socket?.remoteAddress ?? req.connection?.remoteAddress ?? null,
          label,
          userAgent: req.headers["user-agent"] ?? null,
        },
        ttlSeconds
      );
    },
    readSession(req: AuthRequest): Promise<OwnerSessionPayload | null> {
      return controller.readSessionFromCookieHeader(req.headers.cookie);
    },
    readSessionRecord(req: AuthRequest): Promise<OwnerSessionRecord | null> {
      return controller.readSessionRecordFromCookieHeader(req.headers.cookie);
    },
    liveSessionSubject(idHash: string): Promise<string | null> {
      return controller.liveSessionSubject(idHash);
    },
    revokeSessionId(sessionId: string): Promise<boolean> {
      return controller.revokeSessionFromCookieValue(sessionId);
    },
    revokeSession(req: AuthRequest): Promise<boolean> {
      return controller.revokeSessionFromCookieHeader(req.headers.cookie);
    },
    listSessions(req: AuthRequest, subjectId: string) {
      return controller.listSessions(subjectId, req.headers.cookie);
    },
    revokeSessionByPublicId(subjectId: string, publicId: string) {
      return controller.revokeSessionByPublicId(subjectId, publicId);
    },
    revokeOtherSessions(req: AuthRequest, subjectId: string) {
      return controller.revokeOtherSessions(req.headers.cookie, subjectId);
    },
    revokeAllSessions(subjectId: string) {
      return controller.revokeAllSessions(subjectId);
    },
    listOwnerBearers(subjectId: string) {
      return controller.listOwnerBearers(subjectId);
    },
    revokeOwnerBearer(subjectId: string, publicId: string) {
      return controller.revokeOwnerBearer(subjectId, publicId);
    },
  };
}


/** Who an attempt at a password, code or recovery is for, as far as the request says. */
export interface SignInAttempt {
  readonly person?: SignInPerson | null;
  readonly signInName?: string | undefined;
}

/** The sign-in limit (`owner-login-rate-limit.ts`), told whether this browser signed in before as the person the attempt is for. */
export interface SignInLimiter {
  readonly check: (req: OwnerLoginRateLimitRequest, attempt?: SignInAttempt) => Promise<number | null>;
  readonly recordSuccess: (req: OwnerLoginRateLimitRequest, attempt?: SignInAttempt) => Promise<void>;
}

interface OwnerAuthRouteContext {
  readonly csrfPairValid: (req: AuthRequest) => boolean;
  readonly enabled: boolean;
  readonly ensureCsrfToken: (req: AuthRequest, res: AuthResponse) => string;
  readonly loginRateLimiter: SignInLimiter;
  /** Changes when the person's password does, and when they sign browsers out. */
  readonly browserRevision: (person: PersonRecord) => Promise<string>;
  /** Mark this browser as one the person signed in with, good while `browserRevision` stays the same. */
  readonly markKnownBrowser: (req: AuthRequest, res: AuthResponse, person: PersonRecord, browserRevision: string) => void;
  readonly isKnownBrowser: (req: AuthRequest, person: PersonRecord, browserRevision: string) => boolean;
  readonly providerSignInLabel: (req: AuthRequest) => Promise<string | undefined>;
  /** Whether this address could offer a provider sign-in. Reads nothing, so it is safe on the password page. */
  readonly providerOffered: (req: AuthRequest) => boolean;
  readonly notifySessionLogout: (req: AuthRequest) => void;
  readonly onSessionSignedOut: (subjectId: string, sessionIdHash: string) => Promise<void>;
  readonly passwordMatches: (person: PersonRecord, submitted: string) => Promise<OwnerPasswordMatch>;
  /** Burns the same time as a real check, so a wrong sign-in name answers like a wrong password. */
  readonly rejectUnknownPerson: (submitted: string) => Promise<OwnerPasswordMatch>;
  readonly findPersonToSignIn: (signInName: string) => Promise<PersonRecord | null>;
  readonly signInNameRequired: () => Promise<boolean>;
  readonly people: PeopleStore;
  /** The install-wide source, for the login page's hint before anyone has signed in. */
  readonly credentialSource: () => OwnerCredentialSource;
  readonly credentialSourceFor: (person: PersonRecord) => OwnerCredentialSource;
  readonly desktopPairings: DesktopPairingStore;
  readonly instanceIdentity: () => InstanceIdentity;
  readonly observeConsole: () => Promise<ObservedConsole | null>;
  readonly offersClaudeDesktop: () => Promise<boolean>;
  readonly changeAppPassword: (
    password: string,
    subjectId: string,
    keepSessionIdHash: string,
    expectedRevision: string
  ) => Promise<boolean>;
  readonly providerName: string;
  readonly resolvedSubjectId: string;
  readonly rotateCsrfCookie: (req: AuthRequest, res: AuthResponse) => void;
  readonly session: SessionHelpers;
}

interface OwnerPasswordMatch {
  matched: boolean;
  credentialRevision?: string;
}

function isJsonRequest(req: AuthRequest): boolean {
  // Pure JSON callers (CLIs, server-to-server, dashboards using
  // `fetch` with `Content-Type: application/json`) cannot be forged
  // into a cross-origin browser POST without a CORS preflight, so
  // we exempt them from CSRF and preserve existing JSON API
  // behavior. The exemption is intentionally limited to exactly
  // `application/json`: the reference's Fastify body parser only
  // parses `application/json`, so accepting structured-syntax
  // variants like `application/problem+json` for CSRF purposes
  // would diverge from what the route handlers actually decode.
  const contentType =
    typeof (req.headers as Record<string, unknown>)["content-type"] === "string"
      ? ((req.headers as Record<string, string>)["content-type"] as string).toLowerCase()
      : "";
  if (!contentType) {
    return false;
  }
  const mediaType = contentType.split(";")[0]?.trim() ?? "";
  return mediaType === "application/json";
}

function shouldRequireCsrf(req: AuthRequest): boolean {
  // Every browser-submittable POST that is *not* JSON needs CSRF.
  // That includes the obvious form encodings
  // (`application/x-www-form-urlencoded`, `multipart/form-data`)
  // *and* `text/plain`, which the HTML form spec accepts as a third
  // valid `enctype` and which a browser can send cross-origin
  // without a CORS preflight. Exempting only the two form encodings
  // (the prior heuristic) left a `text/plain` bypass.
  return !isJsonRequest(req);
}

function readValidCsrfCookie(req: AuthRequest, csrfSecret: OwnerCsrfSecret): string | null {
  const fromCookie = readCsrfTokenFromCookieHeader(req.headers.cookie);
  if (fromCookie && verifyOwnerCsrfToken(fromCookie, csrfSecret)) {
    return fromCookie;
  }
  return null;
}

function appendCsrfTokenToRequest(req: AuthRequest, token: string): void {
  const nextHeader = req.headers.cookie
    ? `${req.headers.cookie}; ${OWNER_CSRF_COOKIE_NAME}=${token}`
    : `${OWNER_CSRF_COOKIE_NAME}=${token}`;
  (req as unknown as { headers: Record<string, string> }).headers.cookie = nextHeader;
}

function replyCsrfFailure(req: AuthRequest, res: AuthResponse, providerName: string): void {
  if (wantsHtml(req)) {
    if ((req.originalUrl || req.url || "").startsWith("/device")) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.status(403).send(
        renderHostedDocument({
          body: [
            renderPageIntro({ title: "Connect a device" }),
            '<p class="hosted-ui-error" role="alert">This form has expired; try again.</p>',
          ].join("\n"),
          consoleStyle: true,
          providerName: DATACONNECT_PRODUCT_IDENTITY.name,
          title: "Connect a device",
        })
      );
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(403).send(
      renderHostedDocument({
        body: [
          renderPageIntro({
            eyebrow: "Owner approval UI",
            lede: "The form submission is missing a valid CSRF token. Reload the page and try again from a freshly rendered owner-hosted form.",
            title: "Request blocked",
          }),
        ].join("\n"),
        providerName,
        title: `${providerName} — Request blocked`,
      })
    );
    return;
  }
  res
    .status(403)
    .setHeader("Content-Type", "application/json")
    .json({
      error: {
        code: "csrf_token_invalid",
        message: "CSRF token missing or invalid for hosted owner form POST.",
        type: "invalid_request",
      },
    });
}

const TOO_MANY_ATTEMPTS = "Too many attempts. Try again in about ";
const tooManyAttempts = (seconds: number) => `${TOO_MANY_ATTEMPTS}${seconds} seconds.`;

/** The ways in that stay open while sign-in is limited. With several people, any of them may hold a recovery code. */
function otherWaysIn(credentialSource: OwnerCredentialSource, severalPeople: boolean): string {
  const ways = [
    "sign in from a browser you signed in with before",
    ...(credentialSource === "app" || severalPeople ? ["use your recovery code"] : []),
    ...(credentialSource === "app" ? ["set a new password on the computer the server runs on"] : []),
    ...(credentialSource === "env" ? ["get a one-time code on the computer the server runs on"] : []),
    ...(credentialSource === "desktop" ? ["open DataConnect on the computer it runs on"] : []),
  ];
  return `You can also ${ways.join(", or ")}.`;
}

function replyLoginRateLimited(
  req: AuthRequest,
  res: AuthResponse,
  providerName: string,
  retryAfterSeconds: number,
  loginForm?: {
    csrfToken: string;
    returnTo: string;
    themeChoice?: string;
    credentialSource: OwnerCredentialSource;
    providerSignInLabel: string | undefined;
    /** Set when the form asks for a sign-in name. */
    signInName?: string;
  }
): void {
  res.setHeader("Retry-After", String(retryAfterSeconds));
  if (wantsHtml(req)) {
    if (loginForm) {
      sendOwnerLoginPage(
        res,
        providerName,
        loginForm.csrfToken,
        loginForm.returnTo,
        429,
        `${tooManyAttempts(retryAfterSeconds)} ${otherWaysIn(loginForm.credentialSource, loginForm.signInName !== undefined)}`,
        loginForm.themeChoice,
        loginForm.credentialSource,
        {
          providerSignInLabel: loginForm.providerSignInLabel,
          ...(loginForm.signInName === undefined ? {} : { signInName: loginForm.signInName }),
        }
      );
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(429).send(
      renderHostedDocument({
        consoleStyle: true,
        body: [
          renderPageIntro({
            lede: tooManyAttempts(retryAfterSeconds),
            title: "Slow down",
          }),
        ].join("\n"),
        providerName,
        title: `${providerName} — Slow down`,
      })
    );
    return;
  }
  res
    .status(429)
    .setHeader("Content-Type", "application/json")
    .json({
      error: {
        code: "owner_login_rate_limited",
        message: "Too many sign-in attempts. Retry after the indicated delay.",
        type: "slow_down",
      },
    });
}

function replyDisabledLogin(req: AuthRequest, res: AuthResponse, providerName: string): void {
  if (wantsHtml(req)) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(400).send(
      renderOwnerAuthDisabledPage({
        providerName,
        themeChoice: readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
      })
    );
    return;
  }
  res
    .status(400)
    .setHeader("Content-Type", "application/json")
    .json({
      error: {
        code: "owner_auth_disabled",
        message: "Owner sign-in is disabled because no owner password is set.",
        type: "invalid_request",
      },
    });
}

function replyLogoutCsrfFailure(req: AuthRequest, res: AuthResponse, providerName: string): void {
  if (wantsHtml(req)) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(403).send(
      renderHostedDocument({
        body: renderPageIntro({
          eyebrow: "Owner approval UI",
          lede: "The sign-out submission is missing a valid CSRF token. Reload the page and try again.",
          title: "Request blocked",
        }),
        providerName,
        title: `${providerName} — Request blocked`,
      })
    );
    return;
  }
  res
    .status(403)
    .setHeader("Content-Type", "application/json")
    .json({
      error: {
        code: "csrf_token_invalid",
        message: "CSRF token missing or invalid for /owner/logout.",
        type: "invalid_request",
      },
    });
}

function replyLogoutSessionChanged(req: AuthRequest, res: AuthResponse, providerName: string): void {
  if (wantsHtml(req)) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(409).send(
      renderHostedDocument({
        body: renderPageIntro({
          eyebrow: "Owner approval UI",
          lede: "This browser session changed. Reload the page before signing out.",
          title: "Sign-out not done",
        }),
        providerName,
        title: `${providerName} — Sign-out not done`,
      })
    );
    return;
  }
  res
    .status(409)
    .setHeader("Content-Type", "application/json")
    .json({
      error: {
        code: "session_changed",
        message: "The session this sign-out was for is not the current session.",
        type: "invalid_request",
      },
    });
}

function sendOwnerLoginPage(
  res: AuthResponse,
  providerName: string,
  csrfToken: string,
  returnTo: string,
  status: number,
  error: string | null,
  themeChoice?: string,
  credentialSource: OwnerCredentialSource = "env",
  options?: { readonly signInName?: string; readonly providerSignInLabel?: string | undefined }
): void {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.status(status).send(
    renderLoginPage({
      ...(options?.signInName === undefined ? {} : { askSignInName: true, signInName: options.signInName }),
      ...(options?.providerSignInLabel === undefined ? {} : { providerSignInLabel: options.providerSignInLabel }),
      credentialSource,
      csrfToken,
      error,
      providerName,
      returnTo,
      ...(themeChoice === undefined ? {} : { themeChoice }),
    })
  );
}

async function handleOwnerLoginGet(req: AuthRequest, res: AuthResponse, context: OwnerAuthRouteContext): Promise<void> {
  const hasExplicitReturnTo = typeof req.query?.return_to === "string" && req.query.return_to.length > 0;
  const returnTo = readReturnToFromQuery(req);
  res.setHeader("Content-Type", "text/html; charset=utf-8");

  if (!context.enabled) {
    res.status(200).send(
      renderOwnerAuthDisabledPage({
        providerName: context.providerName,
        themeChoice: readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
      })
    );
    return;
  }

  const currentSession = await context.session.readSession(req);
  if (!currentSession) {
    const csrfToken = context.ensureCsrfToken(req, res);
    // An explicit password request never waits on the provider: the page that is
    // the way in while the provider is down must not depend on reading its settings.
    const passwordRequested = req.query?.method === "password";
    const providerSignInLabel = passwordRequested ? undefined : await context.providerSignInLabel(req);
    res.status(200).send(
      renderLoginPage({
        ...(providerSignInLabel === undefined ? {} : { providerSignInLabel }),
        askSignInName: await context.signInNameRequired(),
        credentialSource: context.credentialSource(),
        csrfToken,
        error: null,
        providerName: context.providerName,
        passwordRequested,
        providerLinkBack: passwordRequested && context.providerOffered(req),
        returnTo,
        themeChoice: readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
      })
    );
    return;
  }
  if (hasExplicitReturnTo) {
    res.redirect(returnTo);
    return;
  }
  const csrfToken = context.ensureCsrfToken(req, res);
  res.status(200).send(
    renderSignedInOwnerPage({
      csrfToken,
      providerName: context.providerName,
      subjectId: currentSession.sub,
      themeChoice: readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
    })
  );
}

async function handleOwnerLoginPost(
  req: AuthRequest,
  res: AuthResponse,
  context: OwnerAuthRouteContext
): Promise<void> {
  const returnTo = readReturnToFromBodyOrQuery(req);

  if (!context.enabled) {
    replyDisabledLogin(req, res, context.providerName);
    return;
  }

  // Enforce CSRF before any password check so attackers can't probe
  // password validity over a forged cross-origin POST. We render the
  // CSRF failure page rather than re-rendering the login form so we
  // don't leak whether the password attempt would have succeeded.
  //
  // Pure JSON callers stay exempt for the same reason as the rest
  // of the hosted-form CSRF surface: a cross-origin browser POST
  // with `Content-Type: application/json` requires a CORS preflight
  // and cannot be silently forged, so JSON `/owner/login` keeps
  // its programmatic contract and reaches the password branch.
  if (shouldRequireCsrf(req) && !context.csrfPairValid(req)) {
    const csrfToken = context.ensureCsrfToken(req, res);
    sendOwnerLoginPage(
      res,
      context.providerName,
      csrfToken,
      returnTo,
      403,
      "Session expired or form replay detected. Please try again.",
      readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
      context.credentialSource()
    );
    return;
  }

  // Checked after CSRF (so an attacker cannot cheaply burn the owner's own
  // attempt budget with CSRF-invalid junk — obtaining a valid CSRF pair
  // costs the attacker nothing either, but only real password attempts
  // should count against the throttle) and before the password comparison
  // (so every guess, right or wrong, counts toward the window). With several
  // people the sign-in name is throttled too, so guesses against one person
  // cannot be spread over many addresses.
  const askSignInName = await context.signInNameRequired();
  const signInName = askSignInName && typeof req.body?.signInName === "string" ? req.body.signInName.trim() : "";
  const person = await context.findPersonToSignIn(signInName);
  const attempt: SignInAttempt = { person, signInName: signInName || undefined };
  const retryAfterSeconds = await context.loginRateLimiter.check(req, attempt);
  if (retryAfterSeconds !== null) {
    // Only a browser gets the form back, so only a browser gets a CSRF cookie.
    const loginForm = wantsHtml(req)
      ? {
          csrfToken: context.ensureCsrfToken(req, res),
          credentialSource: context.credentialSource(),
          providerSignInLabel: await context.providerSignInLabel(req),
          returnTo,
          ...(askSignInName ? { signInName } : {}),
          themeChoice: readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
        }
      : undefined;
    replyLoginRateLimited(req, res, context.providerName, retryAfterSeconds, loginForm);
    return;
  }

  const submitted = req.body && typeof req.body.password === "string" ? req.body.password : "";
  const passwordMatch = person
    ? await context.passwordMatches(person, submitted)
    : await context.rejectUnknownPerson(submitted);
  if (!(person && passwordMatch.matched)) {
    const csrfToken = context.ensureCsrfToken(req, res);
    sendOwnerLoginPage(
      res,
      context.providerName,
      csrfToken,
      returnTo,
      401,
      askSignInName ? "Incorrect sign-in name or password." : "Incorrect password.",
      readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
      context.credentialSource(),
      {
        ...(askSignInName ? { signInName } : {}),
        providerSignInLabel: wantsHtml(req) ? await context.providerSignInLabel(req) : undefined,
      }
    );
    return;
  }
  await context.loginRateLimiter.recordSuccess(req, attempt);
  if (!(await finishOwnerSignIn(req, res, context, person, passwordMatch.credentialRevision === undefined ? {} : { credentialRevision: passwordMatch.credentialRevision }))) {
    const csrfToken = context.ensureCsrfToken(req, res);
    sendOwnerLoginPage(
      res,
      context.providerName,
      csrfToken,
      returnTo,
      401,
      "The password changed during sign-in. Try again with the current password.",
      readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
      context.credentialSource(),
      {
        ...(askSignInName ? { signInName } : {}),
        providerSignInLabel: wantsHtml(req) ? await context.providerSignInLabel(req) : undefined,
      }
    );
    return;
  }
  res.redirect(returnTo);
}

async function finishOwnerSignIn(
  req: AuthRequest,
  res: AuthResponse,
  context: OwnerAuthRouteContext,
  person: PersonRecord,
  proof?: SignInProof
): Promise<boolean> {
  // Read before the session is made: that write refuses a password changed meanwhile, so the mark is never for a newer one.
  const browserRevision = await context.browserRevision(person);
  if (!(await context.session.issueSession(res, req, person.subjectId, proof))) return false;
  await context.people.touchSignedIn(person.personId);
  context.markKnownBrowser(req, res, person, browserRevision);
  // A token captured from a pre-login response cannot be reused after sign-in.
  context.rotateCsrfCookie(req, res);
  return true;
}

/** Mark the browser of a live session, when it has no mark that is good now. */
async function markSignedInBrowser(
  req: AuthRequest,
  res: AuthResponse,
  context: OwnerAuthRouteContext,
  person: PersonRecord
): Promise<void> {
  const browserRevision = await context.browserRevision(person);
  if (context.isKnownBrowser(req, person, browserRevision)) return;
  // Read after the revision: a change that ends this session leaves it without a mark for the new revision.
  if ((await context.session.readSessionRecord(req))?.sub !== person.subjectId) return;
  context.markKnownBrowser(req, res, person, browserRevision);
}

async function handleOwnerLogout(req: AuthRequest, res: AuthResponse, context: OwnerAuthRouteContext): Promise<void> {
  // CSRF only applies when owner-auth is enabled. With placeholder
  // auth disabled (no PDPP_OWNER_PASSWORD), there is no session
  // and no CSRF surface to protect; preserve the prior open
  // local-dev behavior so a form-encoded logout POST does not 403.
  // Pure JSON callers stay exempt because they cannot be
  // cross-origin-forged without a CORS preflight; every other
  // browser-submittable POST (form-encoded, multipart, text/plain)
  // requires a valid CSRF pair.
  if (context.enabled && shouldRequireCsrf(req) && !context.csrfPairValid(req)) {
    replyLogoutCsrfFailure(req, res, context.providerName);
    return;
  }
  const endingSession = context.enabled ? await context.session.readSessionRecord(req) : null;
  // Console forms name the session they were drawn for. Validate that binding
  // before revocation or any cookie changes; older clients may omit it.
  if (context.enabled && req.body && Object.hasOwn(req.body, "session_ref")) {
    if (!endingSession || endingSession.publicId !== req.body.session_ref) {
      replyLogoutSessionChanged(req, res, context.providerName);
      return;
    }
  }
  await context.session.revokeSession(req);
  if (endingSession) {
    try {
      await context.onSessionSignedOut(endingSession.sub, endingSession.idHash);
    } catch {
      // Sign-out still clears the session on a storage failure. Never log endpoints or session data.
      console.warn("Could not revoke web push registrations during owner sign-out.");
    }
  }
  context.session.clearSession(res, req);
  context.rotateCsrfCookie(req, res);
  context.notifySessionLogout(req);
  if (wantsHtml(req)) {
    res.redirect("/owner/login");
    return;
  }
  res.status(204).end();
}

function denyOwnerAccess(req: AuthRequest, res: AuthResponse): void {
  if (wantsHtml(req)) {
    const returnTo = encodeURIComponent(deriveReturnToFromRequest(req));
    res.redirect(`/owner/login?return_to=${returnTo}`);
    return;
  }
  res
    .status(401)
    .setHeader("Content-Type", "application/json")
    .json({
      error: {
        code: "owner_session_required",
        message: "Owner session required. Sign in at /owner/login.",
        type: "authentication_error",
      },
    });
}

function accountPreferencesScope(person: PersonRecord): string {
  return crypto.createHash("sha256").update("DataConnect Explore preferences v1\0").update(person.personId).digest("base64url");
}

async function requireSignedInSession(
  req: AuthRequest,
  res: AuthResponse,
  context: OwnerAuthRouteContext
): Promise<OwnerSessionPayload | null> {
  if (!context.enabled) {
    denyOwnerAccess(req, res);
    return null;
  }
  const current = await context.session.readSession(req);
  if (!current) {
    denyOwnerAccess(req, res);
    return null;
  }
  return current;
}

function isCsrfAuthorized(req: AuthRequest, res: AuthResponse, context: OwnerAuthRouteContext): boolean {
  if (context.enabled && shouldRequireCsrf(req) && !context.csrfPairValid(req)) {
    replyCsrfFailure(req, res, context.providerName);
    return false;
  }
  return true;
}

function replyInvalidPairingCode(res: AuthResponse): void {
  res.status(401).setHeader("Content-Type", "application/json").json({
    error: {
      code: "invalid_pairing_code",
      message: "This pairing code is not valid. Create a new one in the server's settings.",
    },
  });
}

async function handleDesktopPairingCreate(
  req: AuthRequest,
  res: AuthResponse,
  context: OwnerAuthRouteContext,
  resolvePublicOrigin: (req: AuthRequest) => string
): Promise<void> {
  if (!isCsrfAuthorized(req, res, context)) return;
  if (!(await requireSignedInSession(req, res, context))) return;
  // The code belongs to this session: it stops working when this session is signed out.
  const issuer = await context.session.readSessionRecord(req);
  if (!issuer) {
    denyOwnerAccess(req, res);
    return;
  }
  const { code, expiresAtMs } = context.desktopPairings.create(issuer.idHash);
  const serverOrigin = new URL(resolvePublicOrigin(req)).origin;
  const identity = context.instanceIdentity();
  res
    .status(201)
    .setHeader("Cache-Control", "no-store")
    .setHeader("Content-Type", "application/json")
    .json({
      object: "desktop_pairing",
      code,
      expires_at: new Date(expiresAtMs).toISOString(),
      expires_in_seconds: DESKTOP_PAIRING_TTL_SECONDS,
      server_origin: serverOrigin,
      server_public_key: identity.publicKey,
      server_fingerprint: identity.fingerprint,
      // The fragment never reaches a server; /settings is the page that made the code.
      link: `${serverOrigin}/settings#code=${code}&key=${identity.publicKey}`,
    });
}

const IDENTITY_NONCE_RE = /^[A-Za-z0-9_-]+$/u;
const IDENTITY_NONCE_MIN_BYTES = 16;
const IDENTITY_NONCE_MAX_BYTES = 64;

/**
 * Public and unauthenticated: it changes nothing and reveals only the public
 * key. The desktop sends a fresh nonce and checks the signature against the key
 * it pinned before it sends a stored session.
 */
function handleDesktopPairingIdentity(
  req: AuthRequest,
  res: AuthResponse,
  context: OwnerAuthRouteContext,
  resolvePublicOrigin: (req: AuthRequest) => string
): void {
  const body: Record<string, unknown> | undefined =
    req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : undefined;
  const nonce = body?.nonce;
  const rawBytes = typeof nonce === "string" && IDENTITY_NONCE_RE.test(nonce) ? Buffer.from(nonce, "base64url") : null;
  if (
    typeof nonce !== "string" ||
    rawBytes === null ||
    rawBytes.toString("base64url") !== nonce ||
    rawBytes.length < IDENTITY_NONCE_MIN_BYTES ||
    rawBytes.length > IDENTITY_NONCE_MAX_BYTES
  ) {
    res.status(400).json({
      error: {
        code: "invalid_request",
        message: "Send a JSON body with a base64url nonce of 16 to 64 bytes.",
      },
    });
    return;
  }
  const identity = context.instanceIdentity();
  const serverOrigin = new URL(resolvePublicOrigin(req)).origin;
  res
    .status(200)
    .setHeader("Cache-Control", "no-store")
    .setHeader("Content-Type", "application/json")
    .json({
      public_key: identity.publicKey,
      fingerprint: identity.fingerprint,
      signature: identity.sign(instanceProofMessage(serverOrigin, nonce)),
    });
}

/**
 * Public: tells a program on this computer that it reached this DataConnect, before that program sends a key. It answers
 * only a program that left its question in this account's folder (`this-computer-question.ts`), and signs that question
 * with what the server sees of its own console; nothing else in the request counts. After a move to another computer
 * with the same identity, a program at the old address could otherwise pass the question on to the new one and show its
 * answer as its own. The console asks here too, before it hands out the file with that program: `offered` says whether
 * it may.
 */
async function handleThisComputerProof(req: AuthRequest, res: AuthResponse, context: OwnerAuthRouteContext): Promise<void> {
  const question = await questionFromThisComputer((req.body as Record<string, unknown> | undefined)?.ask);
  const console = question === null ? null : await context.observeConsole();
  if (question === null || !console) {
    res.status(404).json({
      error: { code: "console_not_observed", message: "This server cannot prove which port of this computer it uses." },
    });
    return;
  }
  const identity = context.instanceIdentity();
  res
    .status(200)
    .setHeader("Cache-Control", "no-store")
    .setHeader("Content-Type", "application/json")
    .json({
      console: console.id,
      offered: await context.offersClaudeDesktop().catch(() => false),
      port: console.port,
      public_key: identity.publicKey,
      signature: identity.sign(thisComputerProofMessage(console, question)),
    });
}

async function handleDesktopPairingRedeem(
  req: AuthRequest,
  res: AuthResponse,
  context: OwnerAuthRouteContext
): Promise<void> {
  if (!context.enabled) {
    res.status(404).json({
      error: { code: "owner_auth_disabled", message: "Desktop pairing is unavailable." },
    });
    return;
  }
  const body: Record<string, unknown> | undefined =
    req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : undefined;
  const code = body?.code;
  const label = body?.label;
  if (
    typeof code !== "string" ||
    code.trim() === "" ||
    code.length > 64 ||
    (label !== undefined && typeof label !== "string")
  ) {
    res.status(400).json({
      error: { code: "invalid_request", message: "Send a JSON body with a pairing code." },
    });
    return;
  }
  // Same throttle as sign-in: checked before the comparison so every guess counts.
  const retryAfterSeconds = await context.loginRateLimiter.check(req);
  if (retryAfterSeconds !== null) {
    res.setHeader("Retry-After", String(retryAfterSeconds));
    res.status(429).json({
      error: {
        code: "owner_login_rate_limited",
        message: "Too many attempts. Retry after the indicated delay.",
        type: "slow_down",
      },
    });
    return;
  }
  // One answer for unknown, expired, used and orphaned codes: no oracle. A code
  // whose issuing session was signed out since is orphaned.
  const issuerIdHash = context.desktopPairings.redeem(code);
  // The new session belongs to whoever made the code, not to the install's configured subject.
  const issuerSubject = issuerIdHash === null ? null : await context.session.liveSessionSubject(issuerIdHash);
  if (issuerIdHash === null || issuerSubject === null) {
    replyInvalidPairingCode(res);
    return;
  }
  await context.loginRateLimiter.recordSuccess(req);
  const identity = context.instanceIdentity();
  const sessionLabel = sanitizeDesktopPairingLabel(label);
  const minted = await context.session.issueToken(req, sessionLabel, DESKTOP_PAIRING_SESSION_TTL_SECONDS, issuerSubject);
  if (!minted) {
    res.status(503).json({
      error: { code: "pairing_unavailable", message: "Could not start a session. Create a new pairing code." },
    });
    return;
  }
  // Sign-out everywhere can land while the session is being written, and it
  // only revokes sessions that already exist. Check again now that the new one
  // does, and take it back if its issuer is gone.
  if ((await context.session.liveSessionSubject(issuerIdHash)) === null) {
    await context.session.revokeSessionId(minted.sessionId);
    replyInvalidPairingCode(res);
    return;
  }
  // The session id leaves only in this body: never a Set-Cookie, never logged.
  res
    .status(200)
    .setHeader("Cache-Control", "no-store")
    .setHeader("Content-Type", "application/json")
    .json({
      object: "desktop_pairing_session",
      session: minted.sessionId,
      expires_at: new Date(minted.expiresAtSeconds * 1000).toISOString(),
      expires_in_seconds: DESKTOP_PAIRING_SESSION_TTL_SECONDS,
      label: sessionLabel,
      server_public_key: identity.publicKey,
      server_fingerprint: identity.fingerprint,
    });
}

/** The refusal, with no password set, for a request from another device. */
export const LOCAL_REQUESTS_ONLY = {
  code: "local_requests_only",
  message:
    "This server has no password, so it answers only the computer it runs on. To use it from here, set a password where this server runs, then start it again.",
} as const;

/**
 * The refusal, with no password set, while the server may be reachable from outside: then no request is proven
 * to come from this computer, so this computer is refused too. Same code, so callers need not tell them apart.
 */
export const NOT_ANSWERING_WHILE_REACHABLE = {
  code: LOCAL_REQUESTS_ONLY.code,
  message:
    "This server has no password. It may still be reachable from outside, so it is not answering, even on this computer. Set a password where this server runs, then start it again.",
} as const;

/** The no-password refusal for this request: which of the two states it was refused in. */
export function localRequestsOnlyRefusal(req: unknown): { readonly code: string; readonly message: string } {
  return requestArrivedWhileReachableFromOutside(req) ? NOT_ANSWERING_WHILE_REACHABLE : LOCAL_REQUESTS_ONLY;
}

function handleDisabledOwnerSession(
  req: AuthRequest,
  res: AuthResponse,
  next: AuthNextFunction,
  allowUnauthenticatedWhenDisabled: boolean,
  isFromThisDevice: (req: AuthRequest) => boolean
): void {
  if (allowUnauthenticatedWhenDisabled) {
    if (isFromThisDevice(req)) {
      next();
      return;
    }
    // No password exists to ask for, so the machine itself is the owner. A request that does not
    // come from it is not the owner, and no sign-in page can fix that: say what does.
    res
      .status(403)
      .setHeader("Content-Type", "application/json")
      .json({
        error: { ...localRequestsOnlyRefusal(req), type: "permission_error" },
      });
    return;
  }
  denyOwnerAccess(req, res);
}

/**
 * Build the owner-auth placeholder. Returns an object with:
 *   - `enabled`: whether placeholder auth is active (password configured)
 *   - `subjectId`: the single owner subject id to use when enabled
 *   - `attachRoutes(app)`: wire `/owner/login*`, `/owner/logout` and the
 *     `/owner/session` admission check
 *   - `requireOwnerSession(req, res, next)`: Express middleware that gates
 *     a protected route. Redirects browsers to `/owner/login`, returns 401
 *     JSON to non-HTML callers.
 */
function initialCredentialSource(
  password: string | null | undefined,
  passwordManagedByDesktop: boolean,
  passwordVerifier: OwnerPasswordVerifier | null
): OwnerCredentialSource {
  if (password) return passwordManagedByDesktop ? "desktop" : "env";
  return passwordVerifier ? "app" : "disabled";
}

export function createOwnerAuthPlaceholder({
  password,
  passwordManagedByDesktop = false,
  passwordVerifier,
  subjectId,
  providerName = DATACONNECT_PRODUCT_IDENTITY.name,
  sessionTtlSeconds,
  sameSite = "lax",
  forceSecureCookies = false,
  allowUnauthenticatedWhenDisabled = true,
  isFromThisDevice = () => false,
  csrfSecret: csrfSecretOverride = null,
  loginRateLimit = {},
  householdProviderOrigin,
  readProviderLabel = async () => (await readOidcConfig("active"))?.label,
  resumeApproval = async () => null,
  resolvePublicOrigin,
  hasOutsideAddress = false,
  hasOtherPersonPassword = false,
  hasActiveHouseholdProvider = false,
  instanceIdentity,
  observeConsole = async () => null,
  offersClaudeDesktop = async () => false,
  sessionStore,
  passwordVerifierStore,
  peopleStore,
  onPersonAccessChanged,
  onPersonAdminAccessLost,
  onSessionSignedOut = revokeWebPushForSignedOutSession,
  // Without the server's own, nobody can leave: their permissions could not be ended first.
  endLeaverAccess = async () => ({ code: "temporarily_unavailable", message: "Leaving is not available here", question: null, status: 503 }),
}: OwnerAuthPlaceholderOptions): OwnerAuthPlaceholder {
  // `exactOptionalPropertyTypes` won't accept `undefined` in these fields,
  // so we fall back to the declared `null` sentinel the controller already
  // understands as "not provided."
  let activePasswordVerifier = passwordVerifier ?? null;
  let credentialSource = initialCredentialSource(password, passwordManagedByDesktop, activePasswordVerifier);
  const needsSessionGate =
    (typeof password === "string" && password.length > 0) ||
    passwordVerifier != null ||
    hasOtherPersonPassword ||
    hasActiveHouseholdProvider ||
    !allowUnauthenticatedWhenDisabled;
  const sessionController = createOwnerSessionController({
    enabled: needsSessionGate,
    forceSecureCookies,
    password: password ?? null,
    sessionStore: sessionStore ?? getOwnerSessionStore(),
    sameSite,
    ...(sessionTtlSeconds === undefined ? {} : { sessionTtlSeconds }),
    subjectId: subjectId ?? null,
  });
  const { enabled, subjectId: resolvedSubjectId } = sessionController;
  const session = buildSessionHelpers(sessionController);
  const logoutListeners = new Map<string, Set<() => void>>();
  const desktopPairings = createDesktopPairingStore();

  function ownerSessionKey(req: AuthRequest): string | null {
    const cookie = parseCookieHeader(req.headers.cookie)[OWNER_SESSION_COOKIE_NAME];
    return cookie ? crypto.createHash("sha256").update(cookie).digest("base64url") : null;
  }

  function onSessionLogout(req: AuthRequest, listener: () => void): () => void {
    const key = enabled ? ownerSessionKey(req) : null;
    if (!key) return () => undefined;
    let listeners = logoutListeners.get(key);
    if (!listeners) {
      listeners = new Set();
      logoutListeners.set(key, listeners);
    }
    const registered = listeners;
    registered.add(listener);
    return () => {
      registered.delete(listener);
      if (registered.size === 0 && logoutListeners.get(key) === registered) logoutListeners.delete(key);
    };
  }

  function notifySessionLogout(req: AuthRequest): void {
    const key = ownerSessionKey(req);
    if (!key) return;
    const listeners = logoutListeners.get(key);
    logoutListeners.delete(key);
    for (const listener of listeners ?? []) listener();
  }
  // CSRF protection is only meaningful when owner-auth is enabled (the
  // password gates everything). When disabled, the helpers no-op and
  // the routes stay open as before.
  //
  // The CSRF HMAC secret is **not** derived from the owner password.
  // GET /owner/login is unauthenticated and returns a signed token in
  // the hidden field, so any password-derived secret would expose one
  // HMAC sample to every anonymous fetcher and let them brute-force a
  // weak password offline. We mint a random 32-byte secret per process
  // instead. An operator who needs a stable secret across restarts
  // SHOULD pass an explicit `csrfSecret` (high-entropy, unrelated to
  // any user input) — but the default is the random secret.
  const csrfSecret: OwnerCsrfSecret | null = enabled ? (csrfSecretOverride ?? generateOwnerCsrfSecret()) : null;

  // Disabled only for test fixtures that need deterministic unlimited
  // attempts (`loginRateLimit: false`); every real deployment keeps the
  // default throttle. `check` always returning `null` yields a genuine
  // no-op, not merely a very high ceiling.
  const attemptLimiter = loginRateLimit === false ? null : createOwnerLoginRateLimiter(loginRateLimit);
  // Apart from sign-in, so that attempts at one never use up the allowance of the other.
  const recoveryLimiter = loginRateLimit === false ? null : createOwnerLoginRateLimiter(loginRateLimit);
  // Kept only as input to other digests. This password changes only with a restart.
  const environmentPasswordRevision = crypto.createHash("sha256").update(`environment-password:${password ?? ""}`).digest("base64url");
  async function signInRevisions(person: SignInAttempt["person"]): Promise<{ readonly browser: string; readonly password: string }> {
    // Read for an unknown person too, so the time of an answer does not tell a real name from an unknown one.
    const stored = await readPersonSignInState(person ?? null);
    const password = person && usesEnvironmentPassword(person) ? environmentPasswordRevision : (stored.verifierRevision ?? "none");
    return { browser: `${password}.${stored.knownBrowserRevision}`, password };
  }
  const browserRevision = async (person: PersonRecord): Promise<string> => (await signInRevisions(person)).browser;
  function knownBrowserFor(req: AuthRequest, person: SignInPerson, revision: string): KnownBrowser | null {
    const { cookie } = req.headers;
    return cookie
      ? readKnownBrowser(cookie, instanceIdentity().knownBrowserKey(), { browserRevision: revision, subjectId: person.subjectId })
      : null;
  }
  async function limitedAttempt(req: OwnerLoginRateLimitRequest, { person, signInName }: SignInAttempt): Promise<OwnerLoginAttempt> {
    // A pairing code names nobody.
    if (person === undefined) return { signInName };
    const revisions = await signInRevisions(person);
    return {
      knownBrowser: person ? knownBrowserFor(req as AuthRequest, person, revisions.browser) : null,
      signInName,
      signInRevision: revisions.password,
    };
  }
  const loginRateLimiter: SignInLimiter = {
    check: async (req, attempt = {}) => attemptLimiter?.check(req, await limitedAttempt(req, attempt)) ?? null,
    recordSuccess: async (req, attempt = {}) => attemptLimiter?.recordSuccess(req, await limitedAttempt(req, attempt)),
  };
  function markKnownBrowser(req: AuthRequest, res: AuthResponse, person: PersonRecord, revision: string): void {
    appendSetCookie(
      res,
      knownBrowserCookie(instanceIdentity().knownBrowserKey(), { browserRevision: revision, subjectId: person.subjectId }, {
        sameSite,
        secure: forceSecureCookies || cookieIsSecure(req),
      })
    );
  }

  function ensureCsrfToken(req: AuthRequest, res: AuthResponse): string {
    if (!csrfSecret) {
      return "";
    }
    // Reuse the cookie value only if the signature still verifies; an
    // injected/forged cookie would fail verification and is rotated out.
    const fromCookie = readValidCsrfCookie(req, csrfSecret);
    if (fromCookie) {
      return fromCookie;
    }
    const token = issueOwnerCsrfToken(csrfSecret);
    appendSetCookie(
      res,
      buildOwnerCsrfSetCookie(token, {
        maxAgeSeconds: sessionTtlSeconds ?? OWNER_SESSION_ABSOLUTE_MAX_SECONDS,
        sameSite,
        secure: forceSecureCookies || cookieIsSecure(req),
      })
    );
    // Ensure subsequent reads in the same request see the freshly minted
    // token via the request cookie header.
    appendCsrfTokenToRequest(req, token);
    return token;
  }

  function rotateCsrfCookie(req: AuthRequest, res: AuthResponse): void {
    appendSetCookie(
      res,
      buildOwnerCsrfClearCookie({
        sameSite,
        secure: forceSecureCookies || cookieIsSecure(req),
      })
    );
  }

  function requireCsrfPair(req: AuthRequest, res: AuthResponse, next: AuthNextFunction): void {
    if (!(enabled && csrfSecret)) {
      // Owner-auth disabled — no session, no CSRF surface to protect.
      next();
      return;
    }
    const cookieToken = readCsrfTokenFromCookieHeader(req.headers.cookie);
    const formToken =
      (req.body && typeof (req.body as Record<string, unknown>)[OWNER_CSRF_FIELD_NAME] === "string"
        ? ((req.body as Record<string, unknown>)[OWNER_CSRF_FIELD_NAME] as string)
        : "") || "";
    if (!(csrfSecret && validateOwnerCsrfPair(cookieToken, formToken, csrfSecret))) {
      replyCsrfFailure(req, res, providerName);
      return;
    }
    next();
  }

  function requireCsrf(req: AuthRequest, res: AuthResponse, next: AuthNextFunction): void {
    if (!shouldRequireCsrf(req)) { next(); return; }
    requireCsrfPair(req, res, next);
  }

  function requireCookieMutationCsrf(req: AuthRequest, res: AuthResponse, next: AuthNextFunction): void {
    requireCsrfPair(req, res, next);
  }

  function extractCsrfFormToken(req: AuthRequest): string {
    if (!req.body) {
      return "";
    }
    const value = (req.body as Record<string, unknown>)[OWNER_CSRF_FIELD_NAME];
    return typeof value === "string" ? value : "";
  }

  function csrfPairValid(req: AuthRequest): boolean {
    if (!csrfSecret) {
      return false;
    }
    const cookieToken = readCsrfTokenFromCookieHeader(req.headers.cookie);
    const formToken = extractCsrfFormToken(req);
    return validateOwnerCsrfPair(cookieToken, formToken, csrfSecret);
  }

  const people = peopleStore ?? createPeopleStore();
  let installOwnerReady: Promise<PersonRecord> | null = null;
  // The install owner from before several people is person #1. Adopt them
  // before the first look at who exists; adoption is idempotent.
  function ensureInstallOwner(): Promise<PersonRecord> {
    installOwnerReady ??= people.adoptInstallOwner(resolvedSubjectId).catch((error: unknown) => {
      installOwnerReady = null;
      throw error;
    });
    return installOwnerReady;
  }

  // THE RULE: a sign-in with no sign-in name is allowed only while exactly one
  // person exists. From two people on, the name is always asked for, and a
  // missing or unknown name never yields anyone's session, whatever password
  // came with it. There is no fallback to the configured owner at this page;
  // an admin locked out of a several-person install uses the server command
  // (`reset-owner-password <sign-in-name>`, people-admin-reset.ts).
  async function signInNameRequired(): Promise<boolean> {
    await ensureInstallOwner();
    return signInNameRequiredFor(await people.count());
  }

  // One person: the sole person, whatever was typed. Several: only the person
  // whose sign-in name was typed. This is the only place that decides who is
  // signing in.
  async function findPersonToSignIn(signInName: string): Promise<PersonRecord | null> {
    await ensureInstallOwner();
    const everyone = await people.list();
    const found =
      !signInNameRequiredFor(everyone.length)
        ? (everyone[0] ?? null)
        : signInName
          ? await people.findBySignInName(signInName)
          : null;
    // A removed person cannot sign in, whatever the password.
    return found && isActivePerson(found) && foundAtPasswordSignIn(found, everyone.length) ? found : null;
  }

  // Every failed attempt costs one password verification, whatever went wrong:
  // unknown name, removed person, a person with no verifier of their own, the
  // environment password, or a wrong password against a stored verifier. The
  // dummy verifier is made once, ahead of the first request, so the first
  // failure is not slower either. The answer's time does not tell a real name
  // from an unknown one.
  const dummyVerifier = createOwnerPasswordVerifier(crypto.randomBytes(24).toString("base64url"));
  async function burnOneVerification(submitted: string): Promise<void> {
    if (submitted) await verifyOwnerPassword(submitted, await dummyVerifier);
  }
  async function rejectUnknownPerson(submitted: string): Promise<OwnerPasswordMatch> {
    await burnOneVerification(submitted);
    return { matched: false };
  }

  // The install owner signs in with the environment password when one is set
  // (it stays authoritative for them, as before). Every other person, and the
  // owner once the environment password is gone, signs in with their own verifier.
  function usesEnvironmentPassword(person: Pick<PersonRecord, "subjectId">): boolean {
    return person.subjectId === resolvedSubjectId && typeof password === "string" && password.length > 0;
  }

  async function passwordMatches(person: PersonRecord, submitted: string): Promise<OwnerPasswordMatch> {
    if (!submitted) return { matched: false };
    if (usesEnvironmentPassword(person)) {
      const matched = timingSafeEqualString(submitted, password as string);
      if (!matched) await burnOneVerification(submitted);
      return { matched };
    }
    const isInstallOwner = person.subjectId === resolvedSubjectId;
    let verifier = isInstallOwner ? activePasswordVerifier : null;
    let credentialRevision: string | undefined;
    if (passwordVerifierStore) {
      const storedVerifier = await passwordVerifierStore.readVersioned(person.subjectId);
      if (storedVerifier) {
        verifier = storedVerifier.verifier;
        credentialRevision = storedVerifier.revision;
        if (isInstallOwner) activePasswordVerifier = storedVerifier.verifier;
      }
    }
    if (!verifier) return await rejectUnknownPerson(submitted);
    return {
      matched: await verifyOwnerPassword(submitted, verifier),
      ...(credentialRevision === undefined ? {} : { credentialRevision }),
    };
  }

  async function verifyCurrentPassword(req: AuthRequest, person: PersonRecord, submitted: string): Promise<OwnerPasswordCheckResult> {
    if (!submitted) return { status: "invalid" };
    const attempt: SignInAttempt = { person, signInName: person.signInName ?? undefined };
    const retryAfterSeconds = await loginRateLimiter.check(req, attempt);
    if (retryAfterSeconds !== null) return { retryAfterSeconds, status: "rate_limited" };
    const result = await passwordMatches(person, submitted);
    if (result.matched) await loginRateLimiter.recordSuccess(req, attempt);
    return { status: result.matched ? "ok" : "invalid" };
  }

  function credentialSourceFor(person: PersonRecord): OwnerCredentialSource {
    if (person.subjectId === resolvedSubjectId) return credentialSource;
    return person.hasVerifier ? "app" : "provider";
  }

  async function changeAppPassword(
    newPassword: string,
    subjectId: string,
    keepSessionIdHash: string,
    expectedRevision: string
  ): Promise<boolean> {
    if (!passwordVerifierStore || !passwordVerifierStore.isDurable()) {
      throw new Error("App-managed password changes require a durable verifier store.");
    }
    const verifier = await createOwnerPasswordVerifier(newPassword);
    const changed = await passwordVerifierStore.writeAndRevokeAccess(
      verifier,
      subjectId,
      keepSessionIdHash,
      expectedRevision
    );
    if (!changed) return false;
    if (subjectId === resolvedSubjectId) activePasswordVerifier = verifier;
    return true;
  }

  /** The open server's person and admin flag for this request: nobody unless it comes from this device. */
  const readOpenPersonRole = (req: AuthRequest) => readOpenPersonRoleOf(people, isFromThisDevice(req));

  function attachRoutes(app: AuthAppLike): void {
    const context: OwnerAuthRouteContext = {
      csrfPairValid,
      credentialSource: () => credentialSource,
      credentialSourceFor,
      findPersonToSignIn,
      people,
      rejectUnknownPerson,
      signInNameRequired,
      browserRevision,
      changeAppPassword,
      desktopPairings,
      instanceIdentity,
      observeConsole,
      offersClaudeDesktop,
      enabled,
      ensureCsrfToken,
      loginRateLimiter,
      isKnownBrowser: (req, person, revision) => knownBrowserFor(req, person, revision) !== null,
      markKnownBrowser,
      notifySessionLogout,
      onSessionSignedOut,
      passwordMatches,
      providerName,
      // The password page is the way in when the provider is down, so a failed
      // provider lookup must never stop it: no label means a plain password page.
      providerOffered: (req) =>
        Boolean(householdProviderOrigin && householdProviderOrigin.request(req) === householdProviderOrigin.configured),
      providerSignInLabel: async (req) => {
        if (!householdProviderOrigin || householdProviderOrigin.request(req) !== householdProviderOrigin.configured) return undefined;
        // A read that never settles must not hold the page either: give up on it.
        let giveUp: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            readProviderLabel(),
            new Promise<undefined>((resolve) => {
              giveUp = setTimeout(() => resolve(undefined), PROVIDER_LOOKUP_MS);
            }),
          ]);
        } catch {
          return undefined;
        } finally {
          clearTimeout(giveUp);
        }
      },
      resolvedSubjectId,
      rotateCsrfCookie,
      session,
    };
    const needsSetup = () =>
      !allowUnauthenticatedWhenDisabled &&
      !(typeof password === "string" && password) &&
      !activePasswordVerifier &&
      !hasOtherPersonPassword &&
      !hasActiveHouseholdProvider;
    app.get("/owner/login", async (req, res) => {
      if (needsSetup()) {
        res.redirect("/setup");
        return;
      }
      await handleOwnerLoginGet(req, res, context);
    });
    app.post("/owner/login", async (req, res) => {
      if (needsSetup()) {
        res.redirect("/setup");
        return;
      }
      await handleOwnerLoginPost(req, res, context);
    });
    app.post("/owner/logout", async (req, res) => await handleOwnerLogout(req, res, context));

    app.get("/owner/password", async (req, res) => {
      const current = await requireSignedInSession(req, res, context);
      if (!current) return;
      const person = await context.people.findBySubject(current.sub);
      res.setHeader("Content-Type", "application/json").status(200).json({
        object: "owner_password",
        source: person ? context.credentialSourceFor(person) : "disabled",
        is_admin: isLiveAdmin(person),
        // Their own, so a person who has none (they joined through the provider) can be asked to choose one.
        sign_in_name: person?.signInName ?? null,
        minimumLength: OWNER_PASSWORD_MIN_LENGTH,
        // True once the install has two or more people: each then signs in with their own password.
        several_people: (await context.people.count()) > 1,
      });
    });

    app.post("/owner/password/change", async (req, res) => {
      if (!isCsrfAuthorized(req, res, context)) return;
      if (!context.enabled) {
        res.status(404).json({
          error: {
            code: "owner_auth_disabled",
            message: "Owner password changes are unavailable.",
          },
        });
        return;
      }
      const current = await requireSignedInSession(req, res, context);
      if (!current) return;
      // A person changes their own password, and only theirs.
      const person = await context.people.findBySubject(current.sub);
      const source = person ? context.credentialSourceFor(person) : "disabled";
      if (source === "desktop") {
        res.status(409).json({
          error: {
            code: "owner_password_desktop_managed",
            message: "DataConnect manages this password. Change it in DataConnect Settings.",
          },
        });
        return;
      }
      if (source === "env") {
        res.status(409).json({
          error: {
            code: "owner_password_env_managed",
            message:
              "This password is set by PDPP_OWNER_PASSWORD. Change that environment variable and restart the server.",
          },
        });
        return;
      }
      if (source === "provider") {
        res.status(409).json({
          error: {
            code: "owner_password_provider_only",
            message: "You have no password yet. Add one from Settings, then My sign-in, and confirm it with your provider.",
          },
        });
        return;
      }
      if (source !== "app" || !person) {
        res.status(404).json({
          error: {
            code: "owner_auth_disabled",
            message: "Owner password changes are unavailable.",
          },
        });
        return;
      }
      const retryAfterSeconds = await context.loginRateLimiter.check(req, { person });
      if (retryAfterSeconds !== null) {
        replyLoginRateLimited(req, res, context.providerName, retryAfterSeconds);
        return;
      }
      const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
      const newPassword = typeof req.body?.newPassword === "string" ? req.body.newPassword : "";
      const passwordMatch = await context.passwordMatches(person, currentPassword);
      if (!passwordMatch.matched || !passwordMatch.credentialRevision) {
        res.status(401).json({
          error: {
            code: "owner_password_invalid",
            message: "Current password is incorrect.",
          },
        });
        return;
      }
      const currentRecord = await context.session.readSessionRecord(req);
      if (!currentRecord) {
        res.status(401).json({
          error: { code: "owner_session_required", message: "Sign in to change the owner password." },
        });
        return;
      }
      await context.loginRateLimiter.recordSuccess(req, { person });
      if (Array.from(newPassword).length < OWNER_PASSWORD_MIN_LENGTH) {
        res.status(400).json({
          error: {
            code: "owner_password_too_short",
            message: NEW_PASSWORD_TOO_SHORT,
          },
        });
        return;
      }
      if (isBlockedOwnerPassword(newPassword)) {
        res.status(400).json({
          error: { code: "owner_password_too_common", message: OWNER_PASSWORD_TOO_COMMON_MESSAGE },
        });
        return;
      }
      try {
        const changed = await context.changeAppPassword(
          newPassword,
          current.sub,
          currentRecord.idHash,
          passwordMatch.credentialRevision
        );
        if (!changed) {
          res.status(409).json({
            error: {
              code: "owner_password_changed",
              message: "The password changed during this request. Sign in with the current password and try again.",
            },
          });
          return;
        }
      } catch {
        res.status(503).json({
          error: {
            code: "owner_password_not_durable",
            message: "Could not save the new password to durable storage.",
          },
        });
        return;
      }
      // The new password ended this browser's mark with all the others.
      await markSignedInBrowser(req, res, context, person);
      res.status(204).end();
    });
    // Body-less admission check for a server that forwards a browser's cookie
    // but cannot validate it itself (the console in a split deployment, before
    // it hands out the owner bearer). Same decision as every other gated
    // route: 204 when `requireOwnerSession` admits the request (a valid
    // session, or the open local-dev posture), otherwise its 401/redirect.
    app.get("/owner/session", async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      let admitted = false;
      let current: OwnerSessionRecord | undefined;
      await requireOwnerSession(req, res, () => { admitted = true; }, record => { current = record; });
      if (!admitted) return;
      const candidate = req.headers[OWNER_BEARER_CACHE_ID_HEADER];
      if (typeof candidate === "string" && /^tok_[A-Za-z0-9_-]{43}$/u.test(candidate)) {
        const candidateSubject = enabled
          ? current?.sub ?? null
          : (await openInstanceSession(people, isFromThisDevice(req), () => {}))?.sub ?? null;
        if (candidateSubject && await isCurrentConsoleBearer(candidateSubject, current?.idHash ?? null, candidate)) {
          res.setHeader(OWNER_BEARER_CACHE_ID_HEADER, candidate);
        }
      }
      res.status(204).end();
    });

    app.get("/owner/sessions", async (req, res) => {
      // The shell reads account details and Explore's preference scope without the session inventory.
      const accountView = req.query?.view === "account";
      res.setHeader("Cache-Control", "private, no-store");
      if (!context.enabled) {
        let admitted = false;
        await requireOwnerSession(req, res, () => { admitted = true; });
        if (!admitted) return;

        const { person, isAdmin } = await readOpenPersonRole(req);
        if (accountView && person) {
          res.status(200).json({
            object: "owner_account",
            name: personDisplayName(person),
            csrfToken: null,
            preferencesScope: accountPreferencesScope(person),
          });
          return;
        }
        res.status(404).json({
          isAdmin,
          error: {
            code: "owner_sessions_disabled",
            message: "Owner sessions are not enabled.",
          },
        });
        return;
      }
      const current = await requireSignedInSession(req, res, context);
      if (!current) return;
      if (accountView) {
        const person = await people.findBySubject(current.sub);
        if (!person || !isActivePerson(person)) {
          denyOwnerAccess(req, res);
          return;
        }
        const session = await context.session.readSessionRecord(req);
        if (!session || session.sub !== current.sub) {
          denyOwnerAccess(req, res);
          return;
        }
        // Every console page asks for this view, so a session older than its browser's mark gets one here.
        await markSignedInBrowser(req, res, context, person);
        res.status(200).json({
          object: "owner_account",
          // An admin who has not chosen a name yet has none to show.
          name: personDisplayName(person),
          sessionRef: session.publicId,
          csrfToken: ensureCsrfToken(req, res),
          preferencesScope: accountPreferencesScope(person),
        });
        return;
      }
      const [sessions, bearers, person] = await Promise.all([
        context.session.listSessions(req, current.sub),
        context.session.listOwnerBearers(current.sub),
        people.findBySubject(current.sub),
      ]);
      res
        .setHeader("Content-Type", "application/json")
        .status(200)
        .json({ object: "owner_sessions", sessions, bearers, isAdmin: isLiveAdmin(person) });
    });

    app.post("/owner/sessions/revoke-others", async (req, res) => {
      if (!isCsrfAuthorized(req, res, context)) return;
      const current = await requireSignedInSession(req, res, context);
      if (!current) return;
      await context.session.revokeOtherSessions(req, current.sub);
      res.status(204).end();
    });

    app.post("/owner/sessions/revoke-all", async (req, res) => {
      if (!isCsrfAuthorized(req, res, context)) return;
      const current = await requireSignedInSession(req, res, context);
      if (!current) return;
      await context.session.revokeAllSessions(current.sub);
      res.status(204).end();
    });

    app.post("/owner/sessions/:publicId/revoke", async (req, res) => {
      if (!isCsrfAuthorized(req, res, context)) return;
      const current = await requireSignedInSession(req, res, context);
      if (!current) return;
      const publicId = req.params?.publicId ?? "";
      if (!/^[A-Za-z0-9_-]{16}$/u.test(publicId)) {
        res.status(400).json({
          error: {
            code: "invalid_request",
            message: "Session id is invalid.",
          },
        });
        return;
      }
      if (!(await context.session.revokeSessionByPublicId(current.sub, publicId))) {
        res.status(404).json({ error: { code: "not_found", message: "Session not found." } });
        return;
      }
      res.status(204).end();
    });

    app.post("/owner/bearers/:publicId/revoke", async (req, res) => {
      if (!isCsrfAuthorized(req, res, context)) return;
      const current = await requireSignedInSession(req, res, context);
      if (!current) return;
      const publicId = req.params?.publicId ?? "";
      if (!/^tok_[A-Za-z0-9_-]{43}$/u.test(publicId)) {
        res.status(400).json({
          error: {
            code: "invalid_request",
            message: "Bearer id is invalid.",
          },
        });
        return;
      }
      if (!(await context.session.revokeOwnerBearer(current.sub, publicId))) {
        res.status(404).json({ error: { code: "not_found", message: "Bearer not found." } });
        return;
      }
      res.status(204).end();
    });

    attachPeopleRoutes(app, {
      endLeaverAccess,
      credentialSourceFor,
      passwordBackedInstallOwner: () => credentialSource === "disabled" ? null : resolvedSubjectId,
      csrfAuthorized: (req, res) => isCsrfAuthorized(req, res, context),
      enabled,
      ensureCsrfToken,
      findPersonToSignIn,
      finishSignIn: (req, res, person) => finishOwnerSignIn(req, res, context, person),
      countWrongRecoveryCode: (req) => recoveryLimiter?.check(req) ?? null,
      markKnownBrowser: async (req, res, person) => markKnownBrowser(req, res, person, await browserRevision(person)),
      hasOutsideAddress,
      instanceIdentity,
      loginRateLimiter,
      passwordMatches,
      ...(onPersonAccessChanged ? { onPersonAccessChanged } : {}),
      ...(onPersonAdminAccessLost ? { onPersonAdminAccessLost } : {}),
      people,
      providerName,
      // Only the two roster-page reads may use the open administrator, and only the own-name write may use the
      // open person, the one the account view shows. Other writes and invite acceptance use the signed-in session.
      ...(!enabled && allowUnauthenticatedWhenDisabled ? {
        readOpenAdministrator: async (req) => {
          const { person, isAdmin } = await readOpenPersonRole(req as unknown as AuthRequest);
          return person && isAdmin ? { sub: person.subjectId } : null;
        },
        readOpenPerson: async (req) => {
          const { person } = await readOpenPersonRole(req as unknown as AuthRequest);
          return person ? { sub: person.subjectId } : null;
        },
        // The shared no-password decision runs first, so a request not proven to come from this computer gets
        // the same refusal and words here as on every other owner route.
        requireOpenServerRequest: (req, res, next) =>
          requireOwnerSession(req as unknown as AuthRequest, res as unknown as AuthResponse, next),
      } : {}),
      providerSignInLabel: context.providerSignInLabel,
      readSession: session.readSession,
      requireSignedIn: (req, res) => requireSignedInSession(req, res, context),
      resolvePublicOrigin,
      setSignInHelpDevice: (req, res, person, secret) =>
        appendSetCookie(res, signInHelpDeviceCookie(person, secret, { secure: forceSecureCookies || cookieIsSecure(req) })),
      signInNameRequired,
    });

    if (enabled) {
      attachOwnerProviderRoutes(app, {
        origin: householdProviderOrigin?.configured ?? null,
        requestOrigin: (req) => householdProviderOrigin?.request(req),
        people,
        readSession: session.readSessionRecord,
        csrfAuthorized: (req, res) => isCsrfAuthorized(req, res, context),
        ensureCsrfToken,
        finishSignIn: (req, res, person, providerProof) => finishOwnerSignIn(req, res, context, person, providerProof ? { providerProof } : undefined),
        verifyCurrentPassword,
        appendCookie: appendSetCookie,
        returnTo: sanitizeReturnTo,
        resumeApproval,
        async endSession(req, res) {
          await context.session.revokeSession(req);
          context.session.clearSession(res, req);
          context.rotateCsrfCookie(req, res);
          context.notifySessionLogout(req);
        },
        async renderLoginFailure(req, res, { error, returnTo, status }) {
          sendOwnerLoginPage(
            res,
            context.providerName,
            context.ensureCsrfToken(req, res),
            returnTo,
            status,
            error,
            readHostedThemeChoiceFromCookieHeader(req.headers.cookie),
            context.credentialSource(),
            {
              ...(await context.signInNameRequired() ? { signInName: "" } : {}),
              providerSignInLabel: await context.providerSignInLabel(req),
            }
          );
        },
        passwordBackedInstallOwner: () => credentialSource === "disabled" ? null : resolvedSubjectId,
        passwordThroughProvider: (person) => {
          const source = credentialSourceFor(person);
          return source === "provider" ? "first" : passwordKeptByDataConnect(source) ? "replace" : null;
        },
        passwordRevision: readPersonVerifierRevision,
        async setPasswordThroughProvider(person, verifier, sessionIdHash, signInName, proof, replacing) {
          if (!passwordVerifierStore || !passwordVerifierStore.isDurable()) return false;
          const written = await passwordVerifierStore.writeAndRevokeAccess(
            verifier, person.subjectId, replacing === null ? sessionIdHash : null, replacing ?? undefined, replacing === null, signInName,
            providerPasswordFence(person, { ...proof, sessionHash: sessionIdHash }),
          );
          if (written && person.subjectId === resolvedSubjectId) activePasswordVerifier = verifier;
          return written;
        },
      });
    }

    app.post("/owner/this-computer", async (req, res) => {
      await handleThisComputerProof(req, res, context);
    });
    if (resolvePublicOrigin) {
      app.post("/owner/desktop-pairings/identity", (req, res) => {
        handleDesktopPairingIdentity(req, res, context, resolvePublicOrigin);
      });
      app.post("/owner/desktop-pairings", async (req, res) => {
        await handleDesktopPairingCreate(req, res, context, resolvePublicOrigin);
      });
      app.post("/owner/desktop-pairings/redeem", async (req, res) => {
        await handleDesktopPairingRedeem(req, res, context);
      });
    }
  }

  async function requireOwnerSession(
    req: AuthRequest,
    res: AuthResponse,
    next: AuthNextFunction,
    onSession: ((record: OwnerSessionRecord) => void) | undefined = undefined,
  ): Promise<void> {
    if (!enabled) {
      // Owner auth is disabled (no PDPP_OWNER_PASSWORD). Whether that means
      // "open" depends on the deployment posture the host computed:
      //   - local-dev / explicit override → fall through (frictionless dev).
      //   - any internet-facing posture    → fail closed (401 / login redirect).
      // Security audit S-1: an unset password must never silently open the
      // owner control plane on a hosted surface. The host's boot guard makes
      // hosted-without-password unreachable; this is defense in depth.
      handleDisabledOwnerSession(req, res, next, allowUnauthenticatedWhenDisabled, isFromThisDevice);
      return;
    }

    const current = await session.readSessionRecord(req);
    if (current) {
      req.ownerSession = { sub: current.sub, iat: current.iat, exp: current.exp };
      onSession?.(current);
      next();
      return;
    }

    denyOwnerAccess(req, res);
  }

  return {
    attachRoutes,
    csrfCookieName: OWNER_CSRF_COOKIE_NAME,
    csrfFieldName: OWNER_CSRF_FIELD_NAME,
    enabled,
    setPasswordVerifier(verifier) {
      activePasswordVerifier = verifier;
      credentialSource = "app";
    },
    ensureCsrfToken,
    onSessionLogout,
    ownerSessionIsLive: async (idHash) => (await session.liveSessionSubject(idHash)) !== null,
    readOwnerSession: async (req) => await session.readSession(req),
    verifyCurrentPassword,
    readOwnerSessionIdHash: async (req) => (await session.readSessionRecord(req))?.idHash ?? null,
    readOwnerAuthorizationFence: async (req) => {
      const record = await session.readSessionRecord(req);
      if (!record) return null;
      const storedVerifier = await passwordVerifierStore?.readVersioned(record.sub);
      return {
        ...(storedVerifier === null || storedVerifier === undefined
          ? {}
          : { credentialRevision: storedVerifier.revision }),
        sessionIdHash: record.idHash,
      };
    },
    renderCsrfField: renderCsrfHiddenField,
    requireCsrf,
    requireCookieMutationCsrf,
    requireOwnerSession,
    subjectId: resolvedSubjectId,
  };
}

export const OWNER_AUTH_DEFAULT_SUBJECT_ID = OWNER_SESSION_DEFAULT_SUBJECT_ID;
export const OWNER_AUTH_COOKIE_NAME = OWNER_SESSION_COOKIE_NAME;
