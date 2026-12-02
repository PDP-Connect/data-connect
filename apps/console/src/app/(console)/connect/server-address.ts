// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { isIP } from "node:net";
import type { DeploymentDiagnostics } from "../lib/ref-client.ts";
import { addressReach, mcpEndpoint } from "./remote-access.ts";

export type ServerAddress =
  | { kind: "public"; address: string; mcpUrl: string }
  | { kind: "this-computer"; address: string | null; mcpUrl: string | null }
  | { kind: "unknown"; address?: never; mcpUrl?: never };

type Environment = DeploymentDiagnostics["environment"];

function reportedOrigin(value: unknown): string | null {
  if (typeof value !== "string" || addressReach(value).kind === "unusable") return null;
  return new URL(value).origin;
}

export function classifyServerAddress(environment: Environment | null, remoteState: unknown, desktop = false): ServerAddress {
  const state = remoteState as { routes?: unknown; journalScan?: unknown; journalUnreadable?: unknown; operationsAvailable?: unknown } | null;
  const publications = Array.isArray(state?.routes)
    ? state.routes.map((route: { published?: unknown } | null) => route?.published)
    : null;
  for (const publication of publications ?? []) {
    const origin = reportedOrigin(publication);
    if (origin && addressReach(origin).kind === "public") return { kind: "public", address: origin, mcpUrl: mcpEndpoint(origin) };
  }

  const rows = Array.isArray(environment) ? environment : [];
  const advertised = rows.find((row) => row?.name === "PDPP_REFERENCE_ORIGIN");
  const address = advertised?.provenance === "present" ? reportedOrigin(advertised.value) : null;
  const advertisedReach = address ? addressReach(address).kind : null;
  if (address && advertisedReach === "public") return { kind: "public", address, mcpUrl: mcpEndpoint(address) };

  if (desktop) {
    const consoleUrl = rows.find((row) => row?.name === "CONSOLE_PUBLIC_URL");
    const local = consoleUrl?.provenance === "present" ? reportedOrigin(consoleUrl.value) : null;
    if (local && addressReach(local).kind === "this-computer") {
      return { kind: "this-computer", address: local, mcpUrl: mcpEndpoint(local) };
    }
    return { kind: "unknown" };
  }

  const noPublication = publications !== null && publications.every((value) => value === null)
    && state?.journalScan === "ok" && state.journalUnreadable === 0 && state.operationsAvailable === true;
  const bind = rows.find((row) => row?.name === "PDPP_BIND_HOST");
  const host = bind?.provenance === "present" ? bind.value?.trim().replace(/^\[|\]$/g, "") : null;
  const loopback = host && isIP(host) !== 0
    && addressReach(`http://${host.includes(":") ? `[${host}]` : host}`).kind === "this-computer";

  if (noPublication && loopback && (advertisedReach === "this-computer" || (advertised?.provenance === "absent" && advertised.value === null))) {
    return { kind: "this-computer", address, mcpUrl: null };
  }
  return { kind: "unknown" };
}
