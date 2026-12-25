// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { proxyReferenceCatchAllForAllowedHost } from "../../reference-proxy.ts";

const prefix = ["v1"] as const;

export const GET = (request: Request, context: Parameters<typeof proxyReferenceCatchAllForAllowedHost>[3]) =>
  proxyReferenceCatchAllForAllowedHost(request, "rs", prefix, context);
export const POST = GET;
export const PUT = GET;
export const PATCH = GET;
export const DELETE = GET;
