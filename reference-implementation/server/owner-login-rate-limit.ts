// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { KnownBrowser } from "./known-browser.ts";
import { isTrustedProxyAddress, parseTrustedProxies, type TrustedProxy } from "./reachability-contract.ts";
import { CLIENT_ADDRESSES_HEADER } from "./request-locality.ts";
import { isThisDeviceHost } from "./this-device-host.ts";

/**
 * Login-attempt throttling for `POST /owner/login` and the other routes that
 * check an owner secret.
 *
 *   - Time-boxed, self-clearing block, never a permanent lockout. Vaultwarden,
 *     Nextcloud, and Authelia all converge on this (see `ai/research/product-design/
 *     self-hosted-owner-login-throttling-converges-on-time-boxed-auto-expiring-ip-keyed-backoff-never-permanent-lockout.md`).
 *   - Every attempt counts against the connection's own peer. When a proxy
 *     reports a visitor's address, the attempt also counts against that visitor,
 *     at the smaller remote allowance. The report only ever ADDS a limit: the
 *     server cannot know how many proxies stand in front of it or who wrote the
 *     report, so the peer's total applies whatever the report says.
 *   - Remote visitors that connect without a proxy each have their own peer, so
 *     together they also stay within the local total.
 *   - With several people, attempts also count against the sign-in name, until
 *     that person's password changes.
 *   - A browser that signed in before has an allowance of its own, used first
 *     (OWASP, "Slow Down Online Guessing Attacks with Device Cookies"). All
 *     of one person's browsers together stay within the local total.
 *   - Local and private-network peers get a looser total than remote ones,
 *     judged by the connection's source address, never by a header.
 *   - Counters hold no password or password hash. The key for a name is a digest
 *     over that name and the revision of the person's password.
 */

export interface OwnerLoginRateLimitRequest {
  readonly connection?: { readonly remoteAddress?: string };
  readonly headers: {
    readonly "x-forwarded-for"?: string;
    readonly [CLIENT_ADDRESSES_HEADER]?: string;
    readonly "x-forwarded-proto"?: string;
    readonly host?: string;
  };
  readonly ip?: string;
  readonly secure?: boolean;
  readonly socket?: { readonly remoteAddress?: string };
}

export interface OwnerLoginRateLimitConfig {
  /** Attempts allowed per key within `windowMs` before throttling trips. */
  readonly max?: number;
  /**
   * Attempts allowed per key for local/private-network callers before
   * throttling trips. Deliberately looser than `max` — see module docstring.
   */
  readonly maxLocal?: number;
  /** Sliding window size, in milliseconds, attempts are counted over. */
  readonly windowMs?: number;
  /**
   * `PDPP_TRUSTED_PROXIES`: peers whose X-Forwarded-For is read, and the
   * proxies to pass over in a reported chain of addresses.
   */
  readonly trustedProxies?: string | null;
}

export interface OwnerLoginAttempt {
  /** Set only for a browser proven to have signed in before as the person this attempt is for (`known-browser.ts`). */
  readonly knownBrowser?: KnownBrowser | null | undefined;
  /** The attempt also counts against this name from any address, at the remote allowance. */
  readonly signInName?: string | undefined;
  /** Changes with the person's password. A new password starts a new count for the name. */
  readonly signInRevision?: string | undefined;
}

export interface OwnerLoginRateLimiter {
  /**
   * Returns the number of seconds the caller must wait before retrying, or
   * `null` if the attempt is allowed and has been counted. Callers call this
   * once per attempt, before checking the secret. A refused attempt checks no
   * secret, so it uses up no allowance.
   */
  check: (req: OwnerLoginRateLimitRequest, attempt?: OwnerLoginAttempt) => number | null;
  /**
   * After a correct secret: gives this one attempt back, so signing in never
   * uses up an allowance. Only a known browser's own count is cleared, because
   * nobody else's attempts are in it.
   */
  recordSuccess: (req: OwnerLoginRateLimitRequest, attempt?: OwnerLoginAttempt) => void;
  /** Counters held now. */
  trackedKeys: () => number;
}

export const OWNER_LOGIN_RATE_LIMIT_DEFAULT_WINDOW_MS = 10 * 60 * 1000;
export const OWNER_LOGIN_RATE_LIMIT_DEFAULT_MAX = 8;
export const OWNER_LOGIN_RATE_LIMIT_DEFAULT_MAX_LOCAL = 100;

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/;
/** Counters kept at once. Past this, new visitors and names share one counter until old ones expire. */
const MAX_TRACKED_KEYS = 10_000;
const OVERFLOW_KEY = "overflow";
const DIRECT_REMOTE_KEY = "direct-remote";
const BROWSER_KEY_PREFIX = "browser:";

function peerAddress(req: OwnerLoginRateLimitRequest): string {
  return req.socket?.remoteAddress || req.connection?.remoteAddress || req.ip || "unknown";
}

const NOT_OUTSIDE_IPV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  NOT_OUTSIDE_IPV4.addSubnet(network, prefix, "ipv4");
}

/** An address on the internet, so one that can stand for a single visitor. Inner networks and proxies cannot. */
function isOutsideAddress(address: string): boolean {
  return isIP(address) === 4 ? !NOT_OUTSIDE_IPV4.check(address) : /^[23][0-9a-f]{3}:/i.test(address);
}

/** One entry of an address chain without quotes, brackets, port or IPv4-mapped prefix; null when it is no address. */
function parseReportedAddress(raw: string): string | null {
  const value = raw.trim().replace(/^"|"$/g, "");
  const bare = /^\[([^\]]+)\](?::\d+)?$/.exec(value)?.[1] ?? /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(value)?.[1] ?? value;
  const address = bare.replace(/^::ffff:(?=\d+\.)/i, "");
  return isIP(address) === 0 ? null : address;
}

/** What one visitor is counted under: an IPv4 address, or the /64 network a household or host holds in IPv6. */
function visitorKey(address: string): string {
  const bare = address.split("%", 1)[0] ?? address;
  if (isIP(bare) !== 6 || bare.includes(".")) {
    return address;
  }
  const [head = "", tail] = new URL(`http://[${bare}]`).hostname.slice(1, -1).split("::");
  const first = head ? head.split(":") : [];
  const last = tail ? tail.split(":") : [];
  const groups = tail === undefined ? first : [...first, ...Array(8 - first.length - last.length).fill("0"), ...last];
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/**
 * The outside address a proxy reported for this request, or null when there is
 * none to count by. Each proxy adds the address it saw at the end, so the chain
 * is read from the end, past the proxies the owner listed.
 */
function reportedVisitor(req: OwnerLoginRateLimitRequest, trustedProxies: readonly TrustedProxy[]): string | null {
  const peer = peerAddress(req);
  const fromTrustedProxy = isTrustedProxyAddress(peer, trustedProxies);
  const chain =
    (fromTrustedProxy || isThisDeviceHost(peer) ? req.headers[CLIENT_ADDRESSES_HEADER] : undefined) ??
    (fromTrustedProxy ? req.headers["x-forwarded-for"] : undefined);
  for (const entry of (chain ?? "").split(",").reverse()) {
    const address = parseReportedAddress(entry);
    if (address === null) {
      return null;
    }
    if (!isTrustedProxyAddress(address, trustedProxies)) {
      return isOutsideAddress(address) ? address : null;
    }
  }
  return null;
}

function isPrivateNetworkHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  if (isThisDeviceHost(normalized)) {
    return true;
  }
  const ipv4 = isIP(normalized) === 4 ? normalized.match(IPV4_RE) : null;
  if (ipv4) {
    const first = Number(ipv4[1]);
    const second = Number(ipv4[2]);
    return (
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 169 && second === 254)
    );
  }
  return isIP(normalized) === 6 && (normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe80:"));
}

/** Hashed, so a long made-up name costs no more memory than a real one. */
function nameKey(signInName: string, signInRevision = ""): string {
  const counted = JSON.stringify([signInName.trim().toLowerCase(), signInRevision]);
  return `name:${createHash("sha256").update(counted).digest("base64url")}`;
}

/** The person's shared count is of the browsers with a good mark, so it starts again when the earlier marks end. */
function browserKeys(browser: KnownBrowser): { readonly own: string; readonly ofPerson: string } {
  const person = createHash("sha256").update(JSON.stringify([browser.subjectId, browser.browserRevision])).digest("base64url");
  return { own: `${BROWSER_KEY_PREFIX}one:${browser.id}`, ofPerson: `${BROWSER_KEY_PREFIX}all:${person}` };
}

interface AttemptWindow {
  count: number;
  resetAt: number;
}

interface Allowance {
  readonly key: string;
  readonly limit: number;
}

/**
 * Sliding-window counter, same shape as `createPublicDcrRateLimiter` in
 * `server/index.ts` — this is the second call site for that pattern, kept as
 * a sibling function rather than a shared abstraction because the two
 * differ in key derivation policy (this one splits local vs. remote
 * thresholds; DCR's does not) and premature sharing would couple two call
 * sites that may evolve independently.
 */
export function createOwnerLoginRateLimiter(config: OwnerLoginRateLimitConfig = {}): OwnerLoginRateLimiter {
  const windowMs = Number.isFinite(config.windowMs)
    ? Math.max(1, config.windowMs as number)
    : OWNER_LOGIN_RATE_LIMIT_DEFAULT_WINDOW_MS;
  const max = Number.isFinite(config.max) ? Math.max(1, config.max as number) : OWNER_LOGIN_RATE_LIMIT_DEFAULT_MAX;
  const maxLocal = Number.isFinite(config.maxLocal)
    ? Math.max(1, config.maxLocal as number)
    : OWNER_LOGIN_RATE_LIMIT_DEFAULT_MAX_LOCAL;
  const trustedProxies = parseTrustedProxies(config.trustedProxies ?? null);
  const attempts = new Map<string, AttemptWindow>();

  function pruneIfLarge(now: number): void {
    if (attempts.size <= 1000) {
      return;
    }
    for (const [key, entry] of attempts.entries()) {
      if (entry.resetAt <= now) {
        attempts.delete(key);
      }
    }
  }

  /** The counter for a key: its own, or the common one while the table is full. A known browser always has its own. */
  function counterFor({ key, limit }: Allowance): Allowance {
    return attempts.has(key) || attempts.size < MAX_TRACKED_KEYS || key.startsWith(BROWSER_KEY_PREFIX)
      ? { key, limit }
      : { key: OVERFLOW_KEY, limit: maxLocal };
  }

  /** Counts one attempt against every allowance, or, when one is used up, counts nothing and returns the wait. */
  function spend(allowances: readonly Allowance[]): number | null {
    const now = Date.now();
    pruneIfLarge(now);
    const counters = allowances.map(counterFor);
    let wait: number | null = null;
    for (const { key, limit } of counters) {
      const current = attempts.get(key);
      // `resetAt` is set when a key is first seen and nothing extends it, so
      // every block clears on its own.
      if (current && current.resetAt > now && current.count >= limit) {
        wait = Math.max(wait ?? 1, Math.ceil((current.resetAt - now) / 1000));
      }
    }
    if (wait !== null) {
      return wait;
    }
    for (const { key } of counters) {
      const current = attempts.get(key);
      if (current && current.resetAt > now) {
        current.count += 1;
      } else {
        attempts.set(key, { count: 1, resetAt: now + windowMs });
      }
    }
    return null;
  }

  function giveBackOne(key: string): void {
    const total = attempts.get(key);
    if (total && total.count > 0) {
      total.count -= 1;
    }
  }

  /** What an attempt counts against when it is not from a known browser. */
  function commonAllowances(
    req: OwnerLoginRateLimitRequest,
    { signInName, signInRevision }: OwnerLoginAttempt
  ): readonly Allowance[] {
    const peer = peerAddress(req);
    const visitor = reportedVisitor(req, trustedProxies);
    const directRemote = !(visitor || isPrivateNetworkHostname(peer));
    return [
      ...(visitor ? [{ key: `visitor:${visitorKey(visitor)}`, limit: max }] : []),
      { key: `peer:${visitorKey(peer)}`, limit: directRemote ? max : maxLocal },
      ...(directRemote ? [{ key: DIRECT_REMOTE_KEY, limit: maxLocal }] : []),
      ...(signInName ? [{ key: nameKey(signInName, signInRevision), limit: max }] : []),
    ];
  }

  function check(req: OwnerLoginRateLimitRequest, attempt: OwnerLoginAttempt = {}): number | null {
    const { knownBrowser } = attempt;
    if (knownBrowser) {
      const { own, ofPerson } = browserKeys(knownBrowser);
      if (spend([{ key: own, limit: max }, { key: ofPerson, limit: maxLocal }]) === null) {
        return null;
      }
    }
    return spend(commonAllowances(req, attempt));
  }

  function recordSuccess(req: OwnerLoginRateLimitRequest, attempt: OwnerLoginAttempt = {}): void {
    const { knownBrowser } = attempt;
    if (knownBrowser) {
      const { own, ofPerson } = browserKeys(knownBrowser);
      attempts.delete(own);
      giveBackOne(ofPerson);
      return;
    }
    for (const allowance of commonAllowances(req, attempt)) {
      giveBackOne(counterFor(allowance).key);
    }
  }

  return { check, recordSuccess, trackedKeys: () => attempts.size };
}
