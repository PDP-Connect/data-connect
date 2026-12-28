// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, timingSafeEqual } from "node:crypto";
import { NEW_PASSWORD_TOO_SHORT } from "@pdpp/display/new-password";
import { escapeHtml, renderActionRow, renderHostedDocument, renderNewPasswordField, renderPageIntro } from "./hosted-ui.ts";
import { createOwnerLoginRateLimiter, type OwnerLoginRateLimitRequest } from "./owner-login-rate-limit.ts";
import { isBlockedOwnerPassword } from "./owner-password-blocklist.ts";
import { createOwnerPasswordVerifier, OWNER_PASSWORD_MIN_LENGTH, ownerPasswordLength } from "./owner-password-verifier.ts";
import type { OwnerPasswordVerifierStore } from "./stores/owner-password-verifier-store.ts";

interface SetupRequest extends OwnerLoginRateLimitRequest {
  readonly body?: Record<string, unknown>;
}

interface SetupResponse {
  redirect: (url: string) => unknown;
  setHeader: (name: string, value: string) => void;
  status: (code: number) => { send: (body: string) => unknown };
}

interface SetupApp {
  get: (path: string, handler: (_req: unknown, res: SetupResponse) => unknown) => void;
  post: (path: string, handler: (req: SetupRequest, res: SetupResponse) => unknown) => void;
}

/** The setup pages come before the first sign-in, so it ends on Home. */
const SIGN_IN_THEN_HOME = "/owner/login?return_to=%2F";

interface SetupOwnerAuth {
  setPasswordVerifier: (verifier: Awaited<ReturnType<typeof createOwnerPasswordVerifier>>) => void;
}

function matchesToken(submitted: string, expected: string): boolean {
  const submittedDigest = createHash("sha256").update(submitted).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(submittedDigest, expectedDigest);
}

function renderSetupPage(
  {
    error,
    errorField,
    success = false,
    token = "",
  }: { error?: string; errorField?: "token" | "password"; success?: boolean; token?: string } = {}
): string {
  const fieldError = (field: "token" | "password") =>
    error && errorField === field ? `<div class="hosted-ui-error" role="alert">${escapeHtml(error)}</div>` : "";
  const body = success
    ? [
        renderPageIntro({
          lede: "Your password is set. You can sign in now.",
          title: "Set up DataConnect",
        }),
        renderActionRow([{ href: SIGN_IN_THEN_HOME, label: "Sign in", variant: "primary" }]),
      ].join("\n")
    : [
        renderPageIntro({
          lede: "Use your setup code to choose a password.",
          title: "Set up DataConnect",
        }),
        `<form class="hosted-ui-surface" method="post" aria-label="Set up DataConnect">
  <div class="hosted-ui-field">
    <label for="setup-token">Setup code</label>
    <input id="setup-token" name="token" value="${escapeHtml(token)}" required autocomplete="off" aria-describedby="setup-token-help" />
    <p class="pdpp-caption" id="setup-token-help">Find the setup code in your server's log, on the line that says setupToken.</p>
    ${fieldError("token")}
  </div>
  ${renderNewPasswordField({ id: "setup-password", label: "Password", name: "password" })}
  ${fieldError("password")}
  ${error && !errorField ? `<div class="hosted-ui-error" role="alert">${escapeHtml(error)}</div>` : ""}
  <div class="hosted-ui-actions">
    <button type="submit" class="hosted-ui-button" data-variant="primary">Set up DataConnect</button>
  </div>
</form>`,
      ].join("\n");

  return renderHostedDocument({
    body,
    consoleStyle: true,
    providerName: "DataConnect",
    title: "Set up DataConnect",
  });
}

function renderSetupUnavailablePage(): string {
  return renderHostedDocument({
    body: [
      renderPageIntro({
        lede: "DataConnect is already set up.",
        title: "Set up DataConnect",
      }),
      renderActionRow([{ href: SIGN_IN_THEN_HOME, label: "Sign in", variant: "primary" }]),
    ].join("\n"),
    consoleStyle: true,
    providerName: "DataConnect",
    title: "Set up DataConnect",
  });
}

/** Once a server is claimed, an old link to its setup page leads to sign-in. Nothing here can set a password. */
export function mountClaimedSetupRedirect(app: Pick<SetupApp, "get">): void {
  app.get("/setup", (_req, res) => res.redirect(SIGN_IN_THEN_HOME));
}

/** Mount the first-run claim page. The store's insert-if-missing is the durable claim race gate. */
export function mountOwnerSetupRoutes(
  app: SetupApp,
  {
    ownerAuth,
    passwordStore,
    rateLimit,
    token,
  }: {
    ownerAuth: SetupOwnerAuth;
    passwordStore: OwnerPasswordVerifierStore;
    rateLimit: { max?: number; maxLocal?: number; trustedProxies?: string | null; windowMs?: number };
    token: string;
  }
): void {
  let tokenConsumed = false;
  const attempts = createOwnerLoginRateLimiter(rateLimit);

  app.get("/setup", async (_req, res) => {
    if (tokenConsumed || (await passwordStore.read())) {
      res.redirect(SIGN_IN_THEN_HOME);
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(200).send(renderSetupPage());
  });

  app.post("/setup", async (req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const submittedToken = typeof req.body?.token === "string" ? req.body.token : "";
    const retryAfter = attempts.check(req);
    if (retryAfter !== null) {
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).send(
        renderSetupPage({ error: "Too many attempts. Try again in a little while.", errorField: "password", token: submittedToken })
      );
      return;
    }
    if (tokenConsumed || (await passwordStore.read())) {
      res.status(403).send(renderSetupUnavailablePage());
      return;
    }

    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!matchesToken(submittedToken, token)) {
      res.status(403).send(renderSetupPage({ error: "That setup code did not work.", errorField: "token", token: submittedToken }));
      return;
    }
    if (ownerPasswordLength(password) < OWNER_PASSWORD_MIN_LENGTH) {
      res
        .status(400)
        .send(renderSetupPage({ error: NEW_PASSWORD_TOO_SHORT, errorField: "password", token: submittedToken }));
      return;
    }

    if (isBlockedOwnerPassword(password)) {
      res.status(400).send(renderSetupPage({ error: "Choose a less common password.", errorField: "password", token: submittedToken }));
      return;
    }

    tokenConsumed = true;
    try {
      const verifier = await createOwnerPasswordVerifier(password);
      if (!(await passwordStore.writeIfMissing(verifier))) {
        res.status(403).send(renderSetupUnavailablePage());
        return;
      }
      ownerAuth.setPasswordVerifier(verifier);
      attempts.recordSuccess(req);
      res.status(201).send(renderSetupPage({ success: true }));
    } catch {
      tokenConsumed = false;
      res
        .status(500)
        .send(renderSetupPage({ error: "We could not save your password. Try again.", errorField: "password", token: submittedToken }));
    }
  });
}
