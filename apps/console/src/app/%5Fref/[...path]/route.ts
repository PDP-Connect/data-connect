// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { proxyReferenceCatchAllForAllowedHost } from "../../reference-proxy.ts";

// Reached only by the /_ref addresses outside the matcher of src/proxy.ts, which
// rewrites all the others. "%5F" is how Next spells a folder that starts with "_".
const prefix = ["_ref"] as const;

export const GET = (request: Request, context: Parameters<typeof proxyReferenceCatchAllForAllowedHost>[3]) =>
  proxyReferenceCatchAllForAllowedHost(request, "as", prefix, context);
export const POST = GET;
export const PUT = GET;
export const PATCH = GET;
export const DELETE = GET;
