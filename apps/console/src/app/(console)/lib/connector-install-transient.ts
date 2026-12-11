// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ConnectorUpdateFailure } from "./connector-install-contract.ts";

interface ResourceServerHttpErrorLike {
  readonly body?: unknown;
  readonly path?: unknown;
  readonly status?: unknown;
}

export function isTransientConnectorInstallCatalogError(err: unknown): boolean {
  const candidate = err as ResourceServerHttpErrorLike;
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    !isCatalogPath(candidate.path) ||
    candidate.status !== 500 ||
    typeof candidate.body !== "string"
  ) {
    return false;
  }
  return (
    candidate.body.includes("Another connector installation is in progress") ||
    candidate.body.includes("Another connector catalog refresh is in progress")
  );
}

function isCatalogPath(path: unknown): boolean {
  return typeof path === "string" && path.split("?", 1)[0] === "/v1/owner/connector-install/catalog";
}

/** The server could not reach the package registry and has no kept list to send. */
export function isRegistryUnreachableCatalogError(err: unknown): boolean {
  const candidate = err as ResourceServerHttpErrorLike;
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    isCatalogPath(candidate.path) &&
    candidate.status === 503
  );
}

const INSTALL_ROUTE_PREFIX = "/v1/owner/connector-install/";
/** Not found, method not allowed, not implemented: what a server without the route family answers. */
const ROUTE_UNAVAILABLE_STATUSES = new Set([404, 405, 501]);

/**
 * True when an install route answered the way a server that predates the
 * route family does, so the page can render without package facts instead of
 * failing. Auth failures and server errors are not "unavailable".
 */
export function isConnectorInstallRouteUnavailableError(err: unknown): boolean {
  const candidate = err as ResourceServerHttpErrorLike;
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof candidate.path === "string" &&
    candidate.path.startsWith(INSTALL_ROUTE_PREFIX) &&
    typeof candidate.status === "number" &&
    ROUTE_UNAVAILABLE_STATUSES.has(candidate.status)
  );
}

// The update route maps registry failures to 503. Other installer errors
// arrive as messages, so only recognize strings the installer actually sends.
export function connectorUpdateFailure(err: unknown): ConnectorUpdateFailure {
  if (err instanceof Error && err.name === "ReferenceServerUnreachableError") return "server";
  const response = err as ResourceServerHttpErrorLike | null | undefined;
  if (response?.path !== "/v1/owner/connector-install/update") return "unknown";
  if (response.status === 503) return "registry";
  if (typeof response.body !== "string") return "unknown";
  const { body } = response;
  if (body === "Connector has no verified update target.") return "no_target";
  if (body.includes("Another connector installation is in progress") || body.includes("Another connector catalog refresh is in progress")) return "busy";
  if (
    body.startsWith("The cosign signature") ||
    /^Blob .* hashes to /.test(body) ||
    body === "Catalog layer has an invalid digest or size" ||
    body === "Verified source declaration does not match installer-core verification." ||
    body === "Signed connector manifest identity does not match the catalog entry."
  ) return "verification";
  return "unknown";
}
