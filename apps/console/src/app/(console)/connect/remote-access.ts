// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { adminName } from "pdpp-reference-implementation/forgot-password-words";
import { isThisDeviceHost } from "pdpp-reference-implementation/this-device-host";
import { START_AFTER_RESTART } from "../settings/desktop-settings-words.ts";

const PRIVATE_172_ADDRESS = /^172\.(1[6-9]|2\d|3[01])\./;
// The URL parser folds every IPv4 spelling to four decimal parts, so this matches an address, never a name.
const IPV4_LITERAL = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const PLAIN_HTTP_ADDRESS = /^https?:\/\/(?:[a-z0-9._~-]+|\[[a-f0-9:.]+\])(?::[0-9]+)?(?:\/[a-z0-9._~:/-]*)?$/i;

export const ADDRESS_AFTER_PASSWORD = "You choose how to get it once step 1 is done.";

export const SAME_COMPUTER_ADDRESS_NOTE = "This address works only on this computer.";
/** What a member of someone else's server is told when it has no address an assistant can reach: the admin sets that up. */
export const MEMBER_ADDRESS_ASK = `Ask ${adminName()} to give it an address your assistant can reach.`;
export const SERVER_ADDRESS_UNCHECKED = "DataConnect could not check how this server is reached.";
export const LOCAL_APP_GUIDANCE = "Apps on this computer can connect now.";
/** Under an app that runs on this computer when this server has no address from outside. */
export const RUNS_ON_THIS_COMPUTER = "Runs on this computer, so it needs no remote access.";
/** The two rows for Claude, when both are offered: where each one is used. */
export const ON_THIS_COMPUTER = "On this computer. Needs no remote access.";
export const CLAUDE_ON_THE_INTERNET = "For claude.ai and your phone. Needs remote access.";
/** Under any other assistant that runs on the internet. */
export const ON_THE_WEB = "On the web. Needs remote access.";
/** The same as `RUNS_ON_THIS_COMPUTER`, under an app the page does not know. */
export const IF_IT_RUNS_ON_THIS_COMPUTER = "If it runs on this computer, it needs no remote access.";
/** What a sleeping computer means for an assistant on the internet, when DataConnect runs on the person's own computer. */
export const worksWhileAwake = (assistant: string) => `${assistant} can reach your data only while your computer is on, awake and running DataConnect. ${START_AFTER_RESTART}`;
export const awaitingCopyValue = (kind: "address" | "command", step: number) => `The ${kind} to paste appears here once step ${step} is done.`;

export type AddressKind = "this-computer" | "private-network" | "public" | "unusable";

/** Who can use an address: only this computer, only the owner's own network, or anyone on the internet. */
export function addressReach(origin: string): { kind: AddressKind; phrase: string | null } {
  // Check the original string before URL parsing can normalize characters.
  const url = PLAIN_HTTP_ADDRESS.test(origin) ? URL.parse(origin) : null;
  if (!url) {
    return { kind: "unusable", phrase: null };
  }
  let host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  host = host.replace(/\.+$/, "");
  if (host === "0.0.0.0" || host === "::" || host === "") return { kind: "unusable", phrase: null };
  // A name under `.localhost` (RFC 6761) never leaves the computer in a browser, so it gets the same words. This
  // only picks the words shown; no gate reads it.
  if (isThisDeviceHost(host) || host.endsWith(".localhost")) return { kind: "this-computer", phrase: "only works on this computer" };
  const firstHextet = host.includes(":") ? Number.parseInt(host.split(":")[0] || "0", 16) : Number.NaN;
  const secondOctet = /^100\.(\d+)\./.exec(host)?.[1];
  const ipv4 = IPV4_LITERAL.test(host);
  const privateName =
    host.endsWith(".local") ||
    (ipv4 && (host.startsWith("10.") || host.startsWith("192.168.") || host.startsWith("169.254.") || PRIVATE_172_ADDRESS.test(host))) ||
    (ipv4 && secondOctet !== undefined && Number(secondOctet) >= 64 && Number(secondOctet) <= 127) ||
    // fc00::/7 (unique local) and fe80::/10 (link local)
    (firstHextet >= 0xfc00 && firstHextet <= 0xfdff) || (firstHextet >= 0xfe80 && firstHextet <= 0xfebf) ||
    (!host.includes(".") && !host.includes(":"));
  return privateName ? { kind: "private-network", phrase: "only works on your own network" } : { kind: "public", phrase: null };
}

/** The address an assistant is given: the origin alone, whatever path or query the page address carried. */
export function mcpEndpoint(origin: string): string {
  return `${new URL(origin).origin}/mcp`;
}

export function needsRemoteAccess(origin: string): boolean {
  return addressReach(origin).kind !== "public";
}
