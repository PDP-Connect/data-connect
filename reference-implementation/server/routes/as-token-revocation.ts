// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  parseRevocationRequest,
  type RevocationRequest,
  type RevocationResult,
  refuseRevocation,
} from "../../operations/as-token-revocation/index.ts";
import type { RouteArg } from "./_route-contract.ts";
import { FORM_MEDIA_TYPE, MAX_FORM_BYTES, strictForm } from "./as-grant-lifecycle.ts";

export const AS_TOKEN_REVOCATION_PATH = "/oauth/revoke";
const RETRY_SECONDS = 300;

interface RevocationHttpRequest {
  readonly body: unknown;
  get: (name: string) => string | undefined;
}
interface RevocationHttpResponse {
  end: () => unknown;
  json: (body: unknown) => unknown;
  setHeader: (name: string, value: string) => unknown;
  status: (code: number) => RevocationHttpResponse;
}
type RevocationHandler = (req: RevocationHttpRequest, res: RevocationHttpResponse) => Promise<void>;
interface RevocationApp {
  post: (path: string, ...args: RouteArg<RevocationHandler>[]) => unknown;
}

export interface MountAsTokenRevocationContext {
  readonly revoke: (request: RevocationRequest, requestTimeMs: number, req: unknown) => Promise<RevocationResult>;
}

async function answer(req: RevocationHttpRequest, now: number, ctx: MountAsTokenRevocationContext): Promise<RevocationResult> {
  const mediaType = req.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
  const form = mediaType === FORM_MEDIA_TYPE ? strictForm(req.body) : undefined;
  if (!form) return refuseRevocation("invalid_request", "A valid URL-encoded form body is required.");
  // An app identifies itself in the form, by its id or a signed assertion. No client here has a password to send.
  if (req.get("Authorization") !== undefined) return refuseRevocation("invalid_client", "Client authentication failed");
  const request = parseRevocationRequest(form, now);
  return "status" in request ? request : await ctx.revoke(request, now, req);
}

/** RFC 7009: 200 only when everything the request asked for is durable, 503 with Retry-After when it could not be made so. */
export function mountAsTokenRevocation(app: RevocationApp, ctx: MountAsTokenRevocationContext): void {
  const handler: RevocationHandler = async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    let result: RevocationResult;
    try {
      result = await answer(req, Date.now(), ctx);
    } catch {
      res.setHeader("Retry-After", String(RETRY_SECONDS));
      res.status(503).json({ error: "temporarily_unavailable" });
      return;
    }
    if (result.status === 200) res.status(200).end();
    else res.status(result.status).json(result.body);
  };
  app.post(AS_TOKEN_REVOCATION_PATH, { bodyLimit: MAX_FORM_BYTES, rawForm: true }, handler);
}
