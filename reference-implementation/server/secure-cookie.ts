// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { IncomingHttpHeaders } from "node:http";
import { getReachabilityRequestContext } from "./reachability-contract.ts";

interface CookieRequest {
  readonly headers: IncomingHttpHeaders;
  readonly secure?: boolean;
}

export function isSecureRequest(req: CookieRequest): boolean {
  const forwarded = req.headers["x-forwarded-proto"];
  return req.secure === true || (typeof forwarded === "string" && forwarded.split(",")[0]?.trim() === "https");
}

/** Whether a cookie set in the answer to this request is `Secure`. */
export function cookieIsSecure(req: CookieRequest): boolean {
  return isSecureRequest(req) || getReachabilityRequestContext(req as never)?.browserOnHttps === true;
}
