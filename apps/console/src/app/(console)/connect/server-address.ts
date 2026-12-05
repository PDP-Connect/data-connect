// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { DeploymentDiagnostics } from "../lib/ref-client.ts";
import { addressReach } from "./remote-access.ts";

export type ServerAddress = (
  | { kind: "public"; address: string; mcpUrl: string }
  | { kind: "this-computer"; address: string; mcpUrl: string }
  | { kind: "unknown"; address?: never; mcpUrl?: never }
) & {
  /** Set when the person looking is a member of someone else's server, who cannot set its address up. */
  member?: true;
};

type AddressDiagnostics = Pick<DeploymentDiagnostics, "mcp_resource">;

export function classifyServerAddress(diagnostics: AddressDiagnostics | null): ServerAddress {
  const resource = diagnostics?.mcp_resource;
  if (typeof resource !== "string") {
    return { kind: "unknown" };
  }
  const url = URL.parse(resource);
  if (!url?.pathname.endsWith("/mcp") || url.search || url.hash) {
    return { kind: "unknown" };
  }
  const reach = addressReach(resource).kind;
  if (reach === "public" && url.protocol === "https:") {
    return { kind: "public", address: url.origin, mcpUrl: resource };
  }
  if (reach === "this-computer") {
    return { kind: "this-computer", address: url.origin, mcpUrl: resource };
  }
  return { kind: "unknown" };
}
