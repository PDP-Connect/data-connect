// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import crypto from "node:crypto";
export {
  OWNER_AUTH_COOKIE_NAME,
  OWNER_AUTH_DEFAULT_SESSION_TTL_SECONDS,
  OWNER_AUTH_DEFAULT_SUBJECT_ID,
  OWNER_SESSION_COOKIE_NAME,
  OWNER_SESSION_DEFAULT_SUBJECT_ID,
  OWNER_SESSION_DEFAULT_TTL_SECONDS,
} from "./owner-session-constants.ts";
import { type PersonScope, type SystemScope, personScopeFromCheckedSubject, requireSystemScope, systemScope } from "./person-scope.ts";
import {
  OWNER_SESSION_ABSOLUTE_MAX_SECONDS,
  OWNER_SESSION_COOKIE_NAME,
  OWNER_SESSION_DEFAULT_SUBJECT_ID,
  OWNER_SESSION_DEFAULT_TTL_SECONDS,
  OWNER_SESSION_ROLLING_IDLE_SECONDS,
} from "./owner-session-constants.ts";

export type OwnerSessionSecret = string | Uint8Array;

export interface OwnerSessionPayload {
  readonly exp: number;
  readonly iat: number;
  readonly sub: string;
}

export interface OwnerSessionRecord extends OwnerSessionPayload {
  readonly idHash: string;
  readonly publicId: string;
  readonly label: string | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
  readonly deviceKey: string | null;
  readonly lastSeenAt: number;
  readonly revokedAt: number | null;
}

export interface OwnerSessionSummary {
  readonly id: string;
  readonly label: string;
  readonly createdAt: number;
  readonly lastSeenAt: number;
  readonly ipAddress: string | null;
  readonly current: boolean;
}

export interface OwnerBearerSummary {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

type MaybePromise<T> = T | Promise<T>;

/** How far a used session's expiry may be pushed out. See `OWNER_SESSION_ROLLING_IDLE_SECONDS`. */
export interface OwnerSessionRollingWindow {
  readonly absoluteMaxSeconds: number;
  readonly idleSeconds: number;
}

export interface OwnerSessionProviderProof {
  readonly issuer: string;
  readonly subject: string;
  readonly revision: string;
}

export interface OwnerSessionStore {
  createSession: (record: OwnerSessionRecord, expectedCredentialRevision?: string, providerProof?: OwnerSessionProviderProof) => MaybePromise<boolean | void>;
  /** Finds the person a session belongs to, so no person exists yet: it takes the install-wide lookup scope. */
  readSession: (system: SystemScope, idHash: string, nowSeconds: number) => MaybePromise<OwnerSessionRecord | null>;
  /** Finds a session row in any state, for signing out with its cookie; the person is then known from the row. */
  findSessionForRevocation: (system: SystemScope, idHash: string) => MaybePromise<OwnerSessionRecord | null>;
  revokeSession: (scope: PersonScope, idHash: string, nowSeconds: number) => MaybePromise<void>;
  touchSession: (
    scope: PersonScope,
    idHash: string,
    nowSeconds: number,
    rolling?: OwnerSessionRollingWindow
  ) => MaybePromise<void>;
  listSessions: (scope: PersonScope, nowSeconds: number) => MaybePromise<readonly OwnerSessionRecord[]>;
  revokeOtherSessions: (scope: PersonScope, keepIdHash: string, nowSeconds: number) => MaybePromise<void>;
  revokeAllSessions: (scope: PersonScope, nowSeconds: number) => MaybePromise<void>;
  revokeByPublicId: (scope: PersonScope, publicId: string, nowSeconds: number) => MaybePromise<boolean>;
  listOwnerBearers: (
    scope: PersonScope,
    nowSeconds: number,
    requireConsoleOwnerSessionBinding?: boolean
  ) => MaybePromise<readonly OwnerBearerSummary[]>;
  revokeOwnerBearer: (scope: PersonScope, publicId: string, nowSeconds: number) => MaybePromise<boolean>;
}

export interface OwnerSessionIssueMetadata {
  readonly credentialRevision?: string;
  readonly providerProof?: OwnerSessionProviderProof;
  readonly deviceKey?: string | null;
  readonly ipAddress?: string | null;
  readonly label?: string | null;
  /** The person this session belongs to. Defaults to the install's configured subject. */
  readonly subjectId?: string;
  readonly userAgent?: string | null;
}

export interface OwnerSessionToken {
  readonly expiresAtSeconds: number;
  readonly sessionId: string;
}

export type OwnerSessionSameSite = "lax" | "strict";

export interface OwnerSessionControllerOptions {
  readonly enabled?: boolean;
  readonly forceSecureCookies?: boolean;
  readonly password?: string | null;
  readonly sameSite?: OwnerSessionSameSite;
  readonly sessionStore: OwnerSessionStore;
  readonly sessionTtlSeconds?: number;
  readonly subjectId?: string | null;
}

export interface OwnerSessionCookieOptions {
  readonly sameSite?: OwnerSessionSameSite;
  readonly secure?: boolean;
}

export interface OwnerSessionSetCookieOptions extends OwnerSessionCookieOptions {
  readonly maxAgeSeconds?: number;
}

export interface OwnerSessionController {
  clearSessionCookieHeader: (opts?: OwnerSessionCookieOptions) => string;
  readonly enabled: boolean;
  issueSessionCookieHeader: (opts?: OwnerSessionCookieOptions, metadata?: OwnerSessionIssueMetadata) => Promise<string | null>;
  /**
   * Mints a session with a caller-chosen TTL and returns the opaque id (the
   * value the session cookie would carry) for a caller that delivers it
   * outside a cookie. Null when owner auth is disabled or the store refuses.
   */
  issueSessionToken: (metadata: OwnerSessionIssueMetadata, ttlSeconds: number) => Promise<OwnerSessionToken | null>;
  /** The subject of a live (not revoked, not expired) session, or null. Does not touch last-seen. */
  liveSessionSubject: (idHash: string) => Promise<string | null>;
  readSessionFromCookieValue: (raw?: string | null) => Promise<OwnerSessionPayload | null>;
  readSessionFromCookieHeader: (header?: string | null) => Promise<OwnerSessionPayload | null>;
  readSessionRecordFromCookieHeader: (header?: string | null) => Promise<OwnerSessionRecord | null>;
  revokeSessionFromCookieHeader: (header?: string | null) => Promise<boolean>;
  revokeSessionFromCookieValue: (raw?: string | null) => Promise<boolean>;
  revokeSessionByPublicId: (subjectId: string, publicId: string) => Promise<boolean>;
  revokeOtherSessions: (header: string | null | undefined, subjectId: string) => Promise<void>;
  revokeAllSessions: (subjectId: string) => Promise<void>;
  listSessions: (subjectId: string, header?: string | null) => Promise<readonly OwnerSessionSummary[]>;
  listOwnerBearers: (subjectId: string) => Promise<readonly OwnerBearerSummary[]>;
  revokeOwnerBearer: (subjectId: string, publicId: string) => Promise<boolean>;
  readonly subjectId: string;
}

function base64UrlEncode(input: string): string {
  return Buffer.from(input).toString("base64url");
}

function base64UrlDecodeToString(input: string): string {
  return Buffer.from(String(input), "base64url").toString("utf8");
}

function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function signPayload(payload: string, secret: OwnerSessionSecret): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

function coerceOwnerSessionPayload(value: unknown): OwnerSessionPayload | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.exp !== "number") {
    return null;
  }
  const sub = typeof candidate.sub === "string" ? candidate.sub : "";
  const iat = typeof candidate.iat === "number" ? candidate.iat : 0;
  return { exp: candidate.exp, iat, sub };
}

export function encodeOwnerSession(payload: OwnerSessionPayload, secret: OwnerSessionSecret): string {
  const body = base64UrlEncode(JSON.stringify(payload));
  const sig = signPayload(body, secret);
  return `${body}.${sig}`;
}

export function decodeOwnerSession(
  token: string,
  secret: OwnerSessionSecret,
  { nowSeconds = Math.floor(Date.now() / 1000) }: { nowSeconds?: number } = {}
): OwnerSessionPayload | null {
  if (typeof token !== "string" || !token.includes(".")) {
    return null;
  }
  const [body, sig] = token.split(".", 2);
  if (!(body && sig)) {
    return null;
  }
  const expectedSig = signPayload(body, secret);
  if (!timingSafeEqualString(sig, expectedSig)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlDecodeToString(body));
  } catch {
    return null;
  }
  const payload = coerceOwnerSessionPayload(parsed);
  if (!payload) {
    return null;
  }
  if (payload.exp <= nowSeconds) {
    return null;
  }
  return payload;
}

/**
 * Derive the HMAC signing secret for the legacy signed-session helpers.
 *
 * Previously this was a single-round SHA-256 hash, which is GPU-fast and
 * offline-brute-forceable if a session cookie leaks. Replaced with scrypt at
 * the same cost parameters used by credential-encryption.ts (N=16384, r=8,
 * p=1) to match the ~100 000× work factor increase.
 *
 * The domain string "pdpp-owner-session-kdf-v1" acts as a fixed application
 * salt that defeats cross-context rainbow tables. The password itself is the
 * per-server variable, so no additional random salt storage is required for
 * this placeholder auth implementation.
 *
 * Migration note: existing signed pdpp_owner_session cookies issued under the old
 * SHA-256 derivation will fail HMAC verification and be silently rejected —
 * the owner must log in again after deploying this change. This is acceptable
 * for the placeholder single-owner auth model.
 */
export function deriveOwnerSessionSecret(password: string): Buffer {
  const domainSalt = Buffer.from("pdpp-owner-session-kdf-v1", "utf8");
  return crypto.scryptSync(password, domainSalt, 32, { maxmem: 64 * 1024 * 1024, N: 16_384, p: 1, r: 8 });
}

export function parseCookieHeader(header?: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header || typeof header !== "string") {
    return out;
  }
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) {
      continue;
    }
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name) {
      continue;
    }
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

function hashOwnerSessionId(sessionId: string): string {
  return crypto.createHash("sha256").update(sessionId).digest("base64url");
}

function generateOwnerSessionId(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/**
 * Test-only. No server code builds this store: the server always uses
 * `getOwnerSessionStore()` (stores/owner-session-store.ts), which refuses a
 * removed person's sessions. This one holds sessions in a map and knows no
 * people, so it must never back a real install.
 */
export function createMemoryOwnerSessionStore(): OwnerSessionStore {
  const sessions = new Map<string, OwnerSessionRecord>();
  return {
    createSession(record, _expectedCredentialRevision, providerProof) {
      if (providerProof) return false;
      const reusable = record.deviceKey
        ? [...sessions.entries()].find(([, existing]) => existing.sub === record.sub && existing.deviceKey === record.deviceKey)
        : undefined;
      if (reusable) {
        sessions.delete(reusable[0]);
        sessions.set(record.idHash, { ...record, publicId: reusable[1].publicId });
        return undefined;
      }
      sessions.set(record.idHash, record);
      return undefined;
    },
    readSession(system: SystemScope, idHash: string, nowSeconds: number): OwnerSessionRecord | null {
      requireSystemScope(system);
      const record = sessions.get(idHash) ?? null;
      if (!record || record.revokedAt !== null || record.exp <= nowSeconds) {
        return null;
      }
      return record;
    },
    findSessionForRevocation(system: SystemScope, idHash: string): OwnerSessionRecord | null {
      requireSystemScope(system);
      return sessions.get(idHash) ?? null;
    },
    revokeSession(scope: PersonScope, idHash: string, nowSeconds: number): void {
      const record = sessions.get(idHash);
      if (!record || record.sub !== scope.personId || record.revokedAt !== null) {
        return;
      }
      sessions.set(idHash, { ...record, revokedAt: nowSeconds });
    },
    touchSession(scope: PersonScope, idHash: string, nowSeconds: number, rolling?: OwnerSessionRollingWindow): void {
      const record = sessions.get(idHash);
      if (!record || record.sub !== scope.personId || record.revokedAt !== null || record.exp <= nowSeconds) {
        return;
      }
      const exp = rolling
        ? Math.max(record.exp, Math.min(nowSeconds + rolling.idleSeconds, record.iat + rolling.absoluteMaxSeconds))
        : record.exp;
      sessions.set(idHash, { ...record, exp, lastSeenAt: nowSeconds });
    },
    listSessions(scope: PersonScope, nowSeconds: number): readonly OwnerSessionRecord[] {
      return [...sessions.values()].filter((record) => record.sub === scope.personId && record.revokedAt === null && record.exp > nowSeconds);
    },
    revokeOtherSessions(scope: PersonScope, keepIdHash: string, nowSeconds: number): void {
      for (const [idHash, record] of sessions) {
        if (record.sub === scope.personId && idHash !== keepIdHash && record.revokedAt === null) {
          sessions.set(idHash, { ...record, revokedAt: nowSeconds });
        }
      }
    },
    revokeAllSessions(scope: PersonScope, nowSeconds: number): void {
      for (const [idHash, record] of sessions) {
        if (record.sub === scope.personId && record.revokedAt === null) {
          sessions.set(idHash, { ...record, revokedAt: nowSeconds });
        }
      }
    },
    revokeByPublicId(scope: PersonScope, publicId: string, nowSeconds: number): boolean {
      for (const [idHash, record] of sessions) {
        if (record.sub === scope.personId && record.publicId === publicId && record.revokedAt === null) {
          sessions.set(idHash, { ...record, revokedAt: nowSeconds });
          return true;
        }
      }
      return false;
    },
    listOwnerBearers(): readonly OwnerBearerSummary[] {
      return [];
    },
    revokeOwnerBearer(): boolean {
      return false;
    },
  };
}

export function readOwnerSessionFromCookieValue(
  raw: string | null | undefined,
  secret: OwnerSessionSecret | null | undefined
): OwnerSessionPayload | null {
  if (!secret || typeof raw !== "string" || !raw) {
    return null;
  }
  return decodeOwnerSession(raw, secret);
}

export function readOwnerSessionFromCookieHeader(
  header: string | null | undefined,
  secret: OwnerSessionSecret | null | undefined
): OwnerSessionPayload | null {
  const cookies = parseCookieHeader(header);
  const raw = cookies[OWNER_SESSION_COOKIE_NAME];
  return readOwnerSessionFromCookieValue(raw ?? null, secret);
}

function sameSiteAttribute(mode: OwnerSessionSameSite | undefined): string {
  return mode === "strict" ? "SameSite=Strict" : "SameSite=Lax";
}

export function buildOwnerSessionSetCookie(
  value: string,
  { maxAgeSeconds, sameSite = "lax", secure = false }: OwnerSessionSetCookieOptions = {}
): string {
  const parts = [`${OWNER_SESSION_COOKIE_NAME}=${value}`];
  parts.push("HttpOnly");
  parts.push(sameSiteAttribute(sameSite));
  parts.push("Path=/");
  if (secure) {
    parts.push("Secure");
  }
  if (typeof maxAgeSeconds === "number") {
    parts.push(`Max-Age=${maxAgeSeconds}`);
  }
  return parts.join("; ");
}

export function buildOwnerSessionClearCookie({
  sameSite = "lax",
  secure = false,
}: OwnerSessionCookieOptions = {}): string {
  const parts = [`${OWNER_SESSION_COOKIE_NAME}=`];
  parts.push("HttpOnly");
  parts.push(sameSiteAttribute(sameSite));
  parts.push("Path=/");
  if (secure) {
    parts.push("Secure");
  }
  parts.push("Max-Age=0");
  return parts.join("; ");
}

/** Looking a session up is how the person is found, so no person exists to scope it to. */
const SESSION_LOOKUP_SCOPE = systemScope("find the person a session cookie belongs to");

function sessionPerson(sub: string): PersonScope {
  return personScopeFromCheckedSubject(sub, "owner_session");
}

export function createOwnerSessionController({
  enabled: enabledOverride,
  password,
  subjectId,
  sessionStore,
  sessionTtlSeconds: configuredTtlSeconds,
  sameSite = "lax",
  forceSecureCookies = false,
}: OwnerSessionControllerOptions): OwnerSessionController {
  const sessionTtlSeconds = configuredTtlSeconds ?? OWNER_SESSION_DEFAULT_TTL_SECONDS;
  // An operator who set their own lifetime gets exactly that; otherwise a used
  // session rolls forward and the cookie lives as long as the longest session.
  const rolling: OwnerSessionRollingWindow | undefined =
    configuredTtlSeconds === undefined
      ? { absoluteMaxSeconds: OWNER_SESSION_ABSOLUTE_MAX_SECONDS, idleSeconds: OWNER_SESSION_ROLLING_IDLE_SECONDS }
      : undefined;
  const cookieMaxAgeSeconds = rolling ? rolling.absoluteMaxSeconds : sessionTtlSeconds;
  const enabled = enabledOverride ?? (typeof password === "string" && password.length > 0);
  const resolvedSubjectId = typeof subjectId === "string" && subjectId ? subjectId : OWNER_SESSION_DEFAULT_SUBJECT_ID;
  const store = sessionStore;

  function resolveCookieFlags({ secure, sameSite: callerSameSite }: OwnerSessionCookieOptions): {
    secure: boolean;
    sameSite: OwnerSessionSameSite;
  } {
    return {
      sameSite: callerSameSite ?? sameSite,
      secure: forceSecureCookies || Boolean(secure),
    };
  }

  async function readSessionRecordFromCookieValue(raw?: string | null): Promise<OwnerSessionRecord | null> {
    if (!enabled) {
      return null;
    }
    if (typeof raw !== "string" || !raw) {
      return null;
  }
    const nowSeconds = Math.floor(Date.now() / 1000);
    const record = await store.readSession(SESSION_LOOKUP_SCOPE, hashOwnerSessionId(raw), nowSeconds);
    if (!record) {
      return null;
    }
    await store.touchSession(sessionPerson(record.sub), record.idHash, nowSeconds, rolling);
    return { ...record, lastSeenAt: nowSeconds };
  }

  async function readSessionRecordFromCookieHeader(header?: string | null): Promise<OwnerSessionRecord | null> {
    const cookies = parseCookieHeader(header);
    return readSessionRecordFromCookieValue(cookies[OWNER_SESSION_COOKIE_NAME] ?? null);
  }

  async function readSessionFromCookieHeader(header?: string | null): Promise<OwnerSessionPayload | null> {
    const record = await readSessionRecordFromCookieHeader(header);
    return record ? { exp: record.exp, iat: record.iat, sub: record.sub } : null;
  }

  async function readSessionFromCookieValue(raw?: string | null): Promise<OwnerSessionPayload | null> {
    const record = await readSessionRecordFromCookieValue(raw);
    return record ? { exp: record.exp, iat: record.iat, sub: record.sub } : null;
  }

  async function liveSessionSubject(idHash: string): Promise<string | null> {
    if (!enabled) {
      return null;
    }
    return (await store.readSession(SESSION_LOOKUP_SCOPE, idHash, Math.floor(Date.now() / 1000)))?.sub ?? null;
  }

  async function issueSessionToken(
    metadata: OwnerSessionIssueMetadata,
    ttlSeconds: number
  ): Promise<OwnerSessionToken | null> {
    if (!enabled) {
      return null;
    }
    const now = Math.floor(Date.now() / 1000);
    const sessionId = generateOwnerSessionId();
    const idHash = hashOwnerSessionId(sessionId);
    const expiresAtSeconds = now + ttlSeconds;
    const created = await store.createSession({
      exp: expiresAtSeconds,
      idHash,
      iat: now,
      publicId: crypto.randomBytes(12).toString("base64url"),
      label: metadata.label?.trim().slice(0, 80) || "Unknown device",
      ipAddress: metadata.ipAddress?.slice(0, 64) || null,
      userAgent: metadata.userAgent?.slice(0, 512) || null,
      deviceKey: metadata.deviceKey?.slice(0, 80) || null,
      lastSeenAt: now,
      revokedAt: null,
      sub: metadata.subjectId ?? resolvedSubjectId,
    }, metadata.credentialRevision, metadata.providerProof);
    if (created === false || (metadata.providerProof && created !== true)) return null;
    return { expiresAtSeconds, sessionId };
  }

  async function issueSessionCookieHeader(
    opts: OwnerSessionCookieOptions = {},
    metadata: OwnerSessionIssueMetadata = {}
  ): Promise<string | null> {
    const token = await issueSessionToken(metadata, sessionTtlSeconds);
    if (!token) return null;
    const flags = resolveCookieFlags(opts);
    return buildOwnerSessionSetCookie(token.sessionId, {
      maxAgeSeconds: cookieMaxAgeSeconds,
      sameSite: flags.sameSite,
      secure: flags.secure,
    });
  }

  async function revokeSessionFromCookieValue(raw?: string | null): Promise<boolean> {
    if (!enabled || typeof raw !== "string" || !raw) {
      return false;
    }
    const now = Math.floor(Date.now() / 1000);
    const idHash = hashOwnerSessionId(raw);
    const record = await store.readSession(SESSION_LOOKUP_SCOPE, idHash, now);
    // Possessing the cookie is the checked credential: revoke the matching row whatever its state.
    const row = record ?? (await store.findSessionForRevocation(SESSION_LOOKUP_SCOPE, idHash));
    if (row) await store.revokeSession(sessionPerson(row.sub), idHash, now);
    return record !== null;
  }

  async function revokeSessionFromCookieHeader(header?: string | null): Promise<boolean> {
    const cookies = parseCookieHeader(header);
    return await revokeSessionFromCookieValue(cookies[OWNER_SESSION_COOKIE_NAME] ?? null);
  }

  async function listSessions(subjectId: string, header?: string | null): Promise<readonly OwnerSessionSummary[]> {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const currentCookie = parseCookieHeader(header)[OWNER_SESSION_COOKIE_NAME];
    const currentIdHash = currentCookie ? hashOwnerSessionId(currentCookie) : null;
    return (await store.listSessions(sessionPerson(subjectId), nowSeconds)).map((record) => ({
      id: record.publicId,
      label: record.label ?? "Unknown device",
      createdAt: record.iat,
      lastSeenAt: record.lastSeenAt,
      ipAddress: record.ipAddress,
      current: record.idHash === currentIdHash,
    }));
  }

  async function revokeSessionByPublicId(subjectId: string, publicId: string): Promise<boolean> {
    return await store.revokeByPublicId(sessionPerson(subjectId), publicId, Math.floor(Date.now() / 1000));
  }

  async function revokeOtherSessions(header: string | null | undefined, subjectId: string): Promise<void> {
    const cookies = parseCookieHeader(header);
    const raw = cookies[OWNER_SESSION_COOKIE_NAME];
    if (!raw) {
      return;
    }
    await store.revokeOtherSessions(sessionPerson(subjectId), hashOwnerSessionId(raw), Math.floor(Date.now() / 1000));
  }

  async function revokeAllSessions(subjectId: string): Promise<void> {
    await store.revokeAllSessions(sessionPerson(subjectId), Math.floor(Date.now() / 1000));
  }

  async function listOwnerBearers(subjectId: string): Promise<readonly OwnerBearerSummary[]> {
    return await store.listOwnerBearers(sessionPerson(subjectId), Math.floor(Date.now() / 1000), enabled);
  }

  async function revokeOwnerBearer(subjectId: string, publicId: string): Promise<boolean> {
    return await store.revokeOwnerBearer(sessionPerson(subjectId), publicId, Math.floor(Date.now() / 1000));
  }

  function clearSessionCookieHeader(opts: OwnerSessionCookieOptions = {}): string {
    const flags = resolveCookieFlags(opts);
    return buildOwnerSessionClearCookie({ sameSite: flags.sameSite, secure: flags.secure });
  }

  return {
    clearSessionCookieHeader,
    enabled,
    listSessions,
    listOwnerBearers,
    issueSessionCookieHeader,
    issueSessionToken,
    liveSessionSubject,
    readSessionFromCookieValue,
    readSessionFromCookieHeader,
    readSessionRecordFromCookieHeader,
    revokeSessionFromCookieHeader,
    revokeSessionFromCookieValue,
    revokeSessionByPublicId,
    revokeOtherSessions,
    revokeAllSessions,
    revokeOwnerBearer,
    subjectId: resolvedSubjectId,
  };
}
