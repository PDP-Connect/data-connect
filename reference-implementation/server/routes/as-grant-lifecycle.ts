// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  executeAsGrantLifecycle,
  LIFECYCLE_SUCCESS_HEADERS,
  type LifecycleCredential,
  type LifecycleDependencies,
  type LifecycleResult,
} from "../../operations/as-grant-lifecycle/index.ts";
import type { RouteArg } from "./_route-contract.ts";

export const AS_GRANT_LIFECYCLE_PATH = "/oauth/grant-lifecycle";
export const FORM_MEDIA_TYPE = "application/x-www-form-urlencoded";
export const MAX_FORM_BYTES = 16 * 1024;
const DEFAULT_RETRY_SECONDS = 300;

interface LifecycleHttpRequest {
  readonly body: unknown;
  get: (name: string) => string | undefined;
}
interface LifecycleHttpResponse {
  json: (body: unknown) => unknown;
  setHeader: (name: string, value: string) => unknown;
  status: (code: number) => LifecycleHttpResponse;
}
type LifecycleHandler = (req: LifecycleHttpRequest, res: LifecycleHttpResponse) => Promise<void>;
interface LifecycleApp {
  post: (path: string, ...args: RouteArg<LifecycleHandler>[]) => unknown;
}

export interface MountAsGrantLifecycleContext<Credential extends LifecycleCredential> {
  readonly now?: () => number;
  /**
   * Supply verified client authentication, strict lifecycle issuer/jti and DPoP checks as applicable,
   * and digest-only public credential lookup with lookupGrantLifecycleByCredentialDigest. The order
   * boundary must recheck coverage and current write authorization. A retired credential can still
   * identify a query; that identity does not authorize a write, and is not proof of history currency.
   */
  readonly dependenciesFor: (headers: {
    readonly authorization: string | undefined;
    readonly dpop: string | undefined;
  }, req: unknown) => LifecycleDependencies<Credential>;
}

export function strictForm(body: unknown): URLSearchParams | undefined {
  // The ordinary qs object silently coalesces some distinct form keys and can drop excess values.
  // This route exclusively accepts a raw form from a lossless transport parser.
  if (typeof body !== "string" || body.startsWith("?") || Buffer.byteLength(body) > MAX_FORM_BYTES) return undefined;
  try {
    decodeURIComponent(body.replaceAll("+", " "));
    const form = new URLSearchParams(body);
    if ([...form.keys()].some((key) => key.startsWith("grant_id[") || key === "")) return undefined;
    return form;
  } catch {
    return undefined;
  }
}

function writeResult(res: LifecycleHttpResponse, result: LifecycleResult): void {
  if (result.status === 503) {
    const retry = result.retryAfterSeconds;
    res.setHeader("Retry-After", String(Number.isSafeInteger(retry) && retry > 0 ? retry : DEFAULT_RETRY_SECONDS));
  }
  res.status(result.status).json(result.body);
}

/** Mount only alongside the lossless form transport and the ordered authentication/store implementation. */
export function mountAsGrantLifecycle<Credential extends LifecycleCredential>(
  app: LifecycleApp,
  ctx: MountAsGrantLifecycleContext<Credential>,
): void {
  const handler: LifecycleHandler = async (req, res) => {
    const now = (ctx.now ?? Date.now)();
    for (const [name, value] of Object.entries(LIFECYCLE_SUCCESS_HEADERS)) res.setHeader(name, value);
    const mediaType = req.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
    const form = mediaType === FORM_MEDIA_TYPE ? strictForm(req.body) : undefined;
    if (!form) {
      writeResult(res, { status: 400, body: { error: "invalid_request", error_description: "A valid URL-encoded form body is required." } });
      return;
    }
    let result: LifecycleResult;
    try {
      const deps = ctx.dependenciesFor({ authorization: req.get("Authorization"), dpop: req.get("DPoP") }, req);
      result = await executeAsGrantLifecycle(form, now, {
        ...deps,
        authenticate: (request) => form.has("client_secret")
          ? Promise.resolve({ status: 401, body: { error: "invalid_client" } } as const)
          : deps.authenticate(request),
      });
    } catch {
      result = { status: 503, body: { error: "temporarily_unavailable" }, retryAfterSeconds: DEFAULT_RETRY_SECONDS };
    }
    writeResult(res, result);
  };
  app.post(AS_GRANT_LIFECYCLE_PATH, { bodyLimit: MAX_FORM_BYTES, rawForm: true }, handler);
}
