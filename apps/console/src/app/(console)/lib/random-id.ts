// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** crypto.randomUUID is missing over plain http on a home-network address; getRandomValues is not. */
export function randomId(): string {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
