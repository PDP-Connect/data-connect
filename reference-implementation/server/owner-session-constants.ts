// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Crypto-free owner-session constants. Split out from owner-session.ts so
// edge-runtime consumers (e.g. apps/console/src/proxy.ts) can read the
// cookie name without pulling in "node:crypto", which does not exist on the
// edge runtime. owner-session.ts re-exports these for existing consumers.

export const OWNER_SESSION_COOKIE_NAME = "pdpp_owner_session";
/**
 * A session ends after 30 days without use. A device that keeps being used
 * stays signed in: every use pushes the expiry out to 30 days from now, never
 * past `ABSOLUTE_MAX` after the sign-in. Applies only when the operator has not
 * set their own session lifetime; an operator-set lifetime is exact.
 */
export const OWNER_SESSION_DEFAULT_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days
export const OWNER_SESSION_ROLLING_IDLE_SECONDS = OWNER_SESSION_DEFAULT_TTL_SECONDS;
export const OWNER_SESSION_ABSOLUTE_MAX_SECONDS = 90 * 24 * 60 * 60; // 90 days
export const OWNER_SESSION_DEFAULT_SUBJECT_ID = "owner_local";

export const OWNER_AUTH_COOKIE_NAME = OWNER_SESSION_COOKIE_NAME;
export const OWNER_AUTH_DEFAULT_SESSION_TTL_SECONDS = OWNER_SESSION_DEFAULT_TTL_SECONDS;
export const OWNER_AUTH_DEFAULT_SUBJECT_ID = OWNER_SESSION_DEFAULT_SUBJECT_ID;

/** The console may ask the existing session check about its cached owner bearer. */
export const OWNER_BEARER_CACHE_ID_HEADER = "x-pdpp-console-bearer-id";
