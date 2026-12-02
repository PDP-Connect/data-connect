// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { trustedMcpResource } from "./trusted-resource.ts";

const HOSTED_MCP_GRANT_VERSION = "0.2.0";

/** Match the advertised RS resource, independent of the authorization request host. */
export function isLocalMcpResource(resource: unknown, resourceBase: string | null | undefined): boolean {
  return typeof resourceBase === "string" && resource === trustedMcpResource(resourceBase);
}

/** Request frozen filters for hosted MCP, while honoring an explicit client version. */
export function withHostedMcpGrantVersion(details: unknown[]): unknown[];
export function withHostedMcpGrantVersion(details: unknown): unknown;
export function withHostedMcpGrantVersion(details: unknown): unknown {
  if (!Array.isArray(details)) {
    return details;
  }
  return details.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return entry;
    }
    const detail = entry as Record<string, unknown>;
    return detail.type === "https://pdpp.dev/data-access" && detail.grant_version === undefined
      ? { ...detail, grant_version: HOSTED_MCP_GRANT_VERSION }
      : detail;
  });
}
