// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { isThisDeviceHost } from "pdpp-reference-implementation/this-device-host";

/**
 * Host-header allowlist for this process's own listener. It is active only when
 * `HOSTNAME` is not a loopback address: in the Docker image (`0.0.0.0`) and when
 * the desktop app listens on the home network (`src-tauri/src/unified.rs`'s
 * `console_process_spec`). With a loopback `HOSTNAME` every Host is accepted.
 *
 * The attack it stops is DNS rebinding. A person who can reach this listener opens
 * an attacker's page at `http://attacker.example:7662`. The attacker then points
 * that name at this server's address, so the browser sends the page's requests
 * here and lets the page read the answers, because to the browser they are still
 * the page's own site. The browser also writes the name the page was opened with
 * in Host, and a page cannot change that. So a Host that is not one of this
 * server's own names is refused before anything else runs. The reference server
 * does the same (`isAllowedRequestHost` in `reachability-contract.ts`). See
 * CVE-2025-49596 (MCP Inspector) and GHSA-89vp-x53w-74fx (Rust MCP SDK).
 *
 * A name is safe to accept when an attacker cannot serve a page under it:
 * - the names in `PDPP_TRUSTED_HOSTS` and the listener's own address;
 * - the host in `PDPP_REFERENCE_ORIGIN`: the owner said it is this server's, and
 *   whoever controls its DNS already receives its visitors;
 * - `localhost` and `127.0.0.1`: a browser takes them to the person's own computer
 *   and asks no outside DNS server.
 *
 * Names are compared whole and as written. A wildcard, a name with one of these as
 * its start or end, and `localhost.` with a trailing dot (which can go to DNS) are
 * other names, so they are refused.
 *
 * This check answers "is this one of the server's names?" and nothing else. A name
 * accepted without being listed says nothing about which computer is asking
 * (`isListedConsoleRequestHost`).
 */
const THIS_COMPUTER_HOSTS: readonly string[] = ["localhost", "127.0.0.1"];

/** One host with an optional port. An IPv6 address keeps its brackets. */
const HOST_WITH_PORT = /^(\[[0-9a-f:.]+\]|[^\s:/\\@,[\]]+)(?::\d{1,5})?$/;

function isLoopbackBindHost(bindHost: string): boolean {
  return bindHost === "" || isThisDeviceHost(bindHost);
}

function requestHostname(host: string): string | null {
  return HOST_WITH_PORT.exec(host.toLowerCase())?.[1] ?? null;
}

/** The host name in the address the owner gave this server, or null when there is none to read. */
function ownAddressHostname(referenceOrigin: string | undefined): string | null {
  const url = URL.parse(referenceOrigin?.trim() ?? "");
  return url?.protocol === "http:" || url?.protocol === "https:" ? url.hostname : null;
}

/** Whether the setup lists this Host: the listener's own address or a name in `PDPP_TRUSTED_HOSTS`. */
export function isListedConsoleHostFor(
  requestHost: string,
  bindHost: string,
  trustedHosts: readonly string[]
): boolean {
  if (isLoopbackBindHost(bindHost)) {
    return true;
  }
  const hostname = requestHostname(requestHost);
  return (
    hostname !== null &&
    (hostname === bindHost.trim().toLowerCase() ||
      trustedHosts.some(trusted => trusted.trim().toLowerCase() === hostname))
  );
}

/**
 * Pure predicate behind `isAllowedConsoleRequestHost`, parameterized for testing
 * without mutating `process.env`.
 */
export function isAllowedConsoleHostFor(
  requestHost: string,
  bindHost: string,
  trustedHosts: readonly string[],
  referenceOrigin?: string
): boolean {
  if (isListedConsoleHostFor(requestHost, bindHost, trustedHosts)) {
    return true;
  }
  const hostname = requestHostname(requestHost);
  return (
    hostname !== null &&
    (THIS_COMPUTER_HOSTS.includes(hostname) || hostname === ownAddressHostname(referenceOrigin))
  );
}

const consoleBindHost = () => process.env.HOSTNAME?.trim() ?? "";
const consoleTrustedHosts = () =>
  (process.env.PDPP_TRUSTED_HOSTS ?? "")
    .split(",")
    .map(host => host.trim())
    .filter(Boolean);

/** The allowlist for this process, from its environment at the time of the request. */
export function isAllowedConsoleRequestHost(host: string): boolean {
  return isAllowedConsoleHostFor(
    host,
    consoleBindHost(),
    consoleTrustedHosts(),
    process.env.PDPP_REFERENCE_ORIGIN
  );
}

/**
 * Whether the setup lists this Host, so that it may count towards "this request
 * comes from this computer" (`markIfFromElsewhere`). The names accepted without
 * being listed only open the page. They do not change which requests count as this
 * computer.
 */
export function isListedConsoleRequestHost(host: string): boolean {
  return isListedConsoleHostFor(host, consoleBindHost(), consoleTrustedHosts());
}

export const HOST_NOT_ALLOWED =
  "Host not allowed. If you run this server, set PDPP_REFERENCE_ORIGIN to the address you open, or add its host name to PDPP_TRUSTED_HOSTS. Then restart it.";
