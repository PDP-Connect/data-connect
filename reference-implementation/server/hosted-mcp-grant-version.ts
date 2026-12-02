// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const HOSTED_MCP_GRANT_VERSION = "0.2.0";

/** Request frozen filters for hosted MCP, while honoring an explicit client version. */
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
