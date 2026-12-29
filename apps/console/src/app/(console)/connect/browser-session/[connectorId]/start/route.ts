// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { extraCopy } from "../../../../sources/add/connect-copy.ts";
import { CREDENTIAL_STORAGE_NOT_READY } from "../../../../lib/connect-error-words.ts";
import { NextResponse } from "next/server";
import { loadBrowserConnectSupport } from "../../../../lib/load-browser-connect-support.ts";
import { requireDashboardAccess } from "../../../../lib/dashboard-access.ts";
import {
  abandonBrowserEnrollmentShell,
  captureStaticSecretCredential,
  createBrowserEnrollmentShell,
  getStaticSecretSetup,
  StaticSecretValidationError,
} from "../../../../lib/ref-client.ts";
import { originMatchesHost, redirectToPublicPath } from "../../../../lib/same-origin-route.ts";
import { BROWSER_SESSION_CONNECTION_PARAM } from "../../browser-session-query.ts";
import { type BrowserCredentialSubmission, browserCredentialSubmission } from "../browser-session-credential-form.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface RouteParams {
  connectorId: string;
}

function pagePath(connectorId: string): string {
  return `/connect/browser-session/${encodeURIComponent(connectorId)}`;
}

function errorPath(
  connectorId: string,
  message: string,
  options: {
    connectionId?: string | null;
    setupFields?: Record<string, string>;
  } = {},
): string {
  const query = new URLSearchParams({ error: message });
  if (options.connectionId) {
    query.set(BROWSER_SESSION_CONNECTION_PARAM, options.connectionId);
  }
  for (const [name, value] of Object.entries(options.setupFields ?? {})) {
    query.set(`field_${name}`, value);
  }
  return `${pagePath(connectorId)}?${query.toString()}`;
}

function readConnectionIdField(formData: FormData): string | null {
  if (!formData.has("connection_id")) {
    return null;
  }
  const value = formData.get("connection_id");
  if (typeof value !== "string") {
    throw new Error("connection_id must be a string");
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error("connection_id must be a non-empty string");
  }
  return trimmed;
}

function readOptionalDisplayNameField(formData: FormData): string | null {
  if (!formData.has("display_name")) {
    return null;
  }
  const value = formData.get("display_name");
  if (typeof value !== "string") {
    throw new Error("display_name must be a string");
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length > 200) {
    throw new Error("display_name must be 200 characters or fewer");
  }
  return trimmed;
}

class BrowserCredentialFormError extends Error {
  readonly setupFields: Record<string, string>;

  constructor(message: string, setupFields: Record<string, string>) {
    super(message);
    this.name = "BrowserCredentialFormError";
    this.setupFields = setupFields;
  }
}

interface CredentialSubmission {
  readonly credentialKind: string;
  /** False for an optional extra, which no message calls a sign-in. */
  readonly signIn: boolean;
  readonly setupFields: Record<string, string>;
  readonly submission: BrowserCredentialSubmission;
}

async function readCredentialSubmission(connectorId: string, formData: FormData): Promise<CredentialSubmission | null> {
  const remember = formData.get("remember_sign_in_details");
  if (remember !== "1" && remember !== "true" && formData.get("credential_capture_required") !== "1") {
    return null;
  }
  const setup = await getStaticSecretSetup(connectorId);
  const result = browserCredentialSubmission(setup, formData);
  if (result === null) {
    return null;
  }
  if (setup.deployment_readiness.state !== "ready") {
    throw new BrowserCredentialFormError(
      setup.deployment_readiness.guidance ?? CREDENTIAL_STORAGE_NOT_READY,
      result.ok ? result.submission.setupFields : result.setupFields,
    );
  }
  if (!result.ok) {
    throw new BrowserCredentialFormError(result.error, result.setupFields);
  }
  return {
    credentialKind: setup.credential_kind,
    signIn: setup.credential_capture.sign_in !== false,
    setupFields: result.submission.setupFields,
    submission: result.submission,
  };
}

async function captureCredential(connectionId: string, submission: CredentialSubmission): Promise<void> {
  await captureStaticSecretCredential({
    connectionId,
    credentialKind: submission.credentialKind,
    secret: submission.submission.secret,
  });
}

function launchPath(connectorId: string, connectionId: string, draft: boolean): string {
  const query = new URLSearchParams({
    [BROWSER_SESSION_CONNECTION_PARAM]: connectionId,
    draft: draft ? "1" : "0",
  });
  return `${pagePath(connectorId)}/launch?${query.toString()}`;
}

async function captureCredentialOrRedirect(
  request: Request,
  connectorId: string,
  connectionId: string,
  credential: CredentialSubmission | null,
  abandonOnFailure: boolean,
): Promise<NextResponse | null> {
  if (!credential) {
    return null;
  }
  try {
    await captureCredential(connectionId, credential);
    return null;
  } catch (err) {
    if (abandonOnFailure) {
      try {
        await abandonBrowserEnrollmentShell(connectionId);
      } catch {
        // Best effort; the shell TTL retires any orphaned draft.
      }
    }
    // A refusal (400 provider rejection / 409 replacement conflict) carries the
    // reference server's own owner-causal copy — surface it verbatim rather
    // than flattening every failure into one generic line the owner cannot act
    // on. The fallback stays for transport-level failures with no envelope.
    const message =
      err instanceof StaticSecretValidationError ? err.message : credential.signIn ? "Could not save the sign-in details." : extraCopy.notSaved;
    return redirectToPublicPath(
      request,
      errorPath(connectorId, message, {
        connectionId: abandonOnFailure ? null : connectionId,
        setupFields: credential.setupFields,
      }),
    );
  }
}

async function startNewBrowserEnrollment(
  request: Request,
  connectorId: string,
  formData: FormData,
  credential: CredentialSubmission | null,
): Promise<NextResponse> {
  const displayName = readOptionalDisplayNameField(formData);
  const shell = await createBrowserEnrollmentShell(connectorId, { displayName });
  const captureError = await captureCredentialOrRedirect(request, connectorId, shell.connection_id, credential, true);
  if (captureError) {
    return captureError;
  }
  return redirectToPublicPath(request, launchPath(connectorId, shell.connection_id, true));
}

export async function POST(request: Request, { params }: { params: Promise<RouteParams> }): Promise<NextResponse> {
  const { connectorId: rawConnectorId } = await params;
  const connectorId = decodeURIComponent(rawConnectorId);

  await requireDashboardAccess(pagePath(connectorId));

  if (!originMatchesHost(request)) {
    return new NextResponse("Forbidden", { status: 403 });
  }

  const browserConnect = await loadBrowserConnectSupport(connectorId);
  if (!browserConnect.browserBound) {
    return redirectToPublicPath(
      request,
      "/sources/add?error=not-browser",
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return redirectToPublicPath(request, errorPath(connectorId, "Invalid browser-session form."));
  }

  let existingConnectionId: string | null;
  try {
    existingConnectionId = readConnectionIdField(formData);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid browser-session form";
    return redirectToPublicPath(request, errorPath(connectorId, message));
  }
  // A reconnect that fails stays on its source. Without the source's ID the page would add a second account.
  const refuse = (message: string, setupFields?: Record<string, string>): NextResponse =>
    redirectToPublicPath(request, errorPath(connectorId, message, { connectionId: existingConnectionId, setupFields }));

  try {
    if (!(browserConnect.canAddAccount || existingConnectionId)) {
      return redirectToPublicPath(
        request,
        "/sources/add?error=not-self-service",
      );
    }

    let credential: CredentialSubmission | null;
    try {
      credential = await readCredentialSubmission(connectorId, formData);
    } catch (err) {
      if (err instanceof BrowserCredentialFormError) {
        return refuse(err.message, err.setupFields);
      }
      return refuse("Could not load the sign-in details form.");
    }

    if (existingConnectionId) {
      const captureError = await captureCredentialOrRedirect(
        request,
        connectorId,
        existingConnectionId,
        credential,
        false,
      );
      if (captureError) {
        return captureError;
      }
      return redirectToPublicPath(request, launchPath(connectorId, existingConnectionId, false));
    }

    return await startNewBrowserEnrollment(request, connectorId, formData, credential);
  } catch (err) {
    return refuse(err instanceof Error ? err.message : "Failed to start browser session");
  }
}
