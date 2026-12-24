// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { parseCookieHeader } from "./owner-session.ts";

/**
 * The mark a browser keeps after someone signs in with it, so the sign-in limit
 * can give that browser an allowance of its own (OWASP device cookies). It is
 * not a credential: it opens nothing, and the password is still checked. It is
 * good for one person only and outlives signing out of the browser itself. It
 * ends when that person's password changes or when they sign browsers out from
 * their account, and is replaced at each sign-in.
 */

const MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
const VALUE_RE = /^([\w-]{22})\.(\d{1,12})\.([\w-]{43})$/;

/** A browser this server marked at an earlier sign-in, and the person it was marked for. */
export interface KnownBrowser extends MarkedPerson {
  readonly id: string;
}

/** Who a mark is for. A mark is good only while the person's browser revision is the one it was made under. */
export interface MarkedPerson {
  /** Changes with the person's password and when they sign browsers out. */
  readonly browserRevision: string;
  readonly subjectId: string;
}

/** One cookie per person, so people who share a browser keep their own. The name carries a hash of the id, not the id. */
function cookieName(person: MarkedPerson): string {
  return `pdpp_known_browser_${createHash("sha256").update(person.subjectId).digest("hex").slice(0, 16)}`;
}

function signature(key: Buffer, person: MarkedPerson, id: string, issuedAt: string): string {
  return createHmac("sha256", key).update(JSON.stringify([person.subjectId, person.browserRevision, id, issuedAt])).digest("base64url");
}

export function knownBrowserCookie(
  key: Buffer,
  person: MarkedPerson,
  { sameSite, secure }: { readonly sameSite: "lax" | "strict"; readonly secure: boolean }
): string {
  const id = randomBytes(16).toString("base64url");
  const issuedAt = String(Math.floor(Date.now() / 1000));
  return [
    `${cookieName(person)}=${id}.${issuedAt}.${signature(key, person, id, issuedAt)}`,
    "HttpOnly",
    `SameSite=${sameSite === "strict" ? "Strict" : "Lax"}`,
    "Path=/",
    ...(secure ? ["Secure"] : []),
    `Max-Age=${MAX_AGE_SECONDS}`,
  ].join("; ");
}

/** The mark this server gave this browser for this person under their present browser revision, or null. */
export function readKnownBrowser(cookieHeader: string | undefined, key: Buffer, person: MarkedPerson): KnownBrowser | null {
  const [, id, issuedAt, presented] = VALUE_RE.exec(parseCookieHeader(cookieHeader)[cookieName(person)] ?? "") ?? [];
  if (!(id && issuedAt && presented) || Number(issuedAt) + MAX_AGE_SECONDS < Date.now() / 1000) {
    return null;
  }
  const expected = signature(key, person, id, issuedAt);
  return timingSafeEqual(Buffer.from(presented), Buffer.from(expected)) ? { ...person, id } : null;
}
