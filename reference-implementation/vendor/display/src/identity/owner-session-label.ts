// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
export const UNNAMED_ACCOUNT_LABEL = "Account";

export function labelOwnerSession(userAgent: string | null): string {
  if (!userAgent) return "Unknown browser";
  const browser = /Firefox\//u.test(userAgent)
    ? "Firefox"
    : /Edg\//u.test(userAgent)
      ? "Edge"
      : /Chrome\//u.test(userAgent)
        ? "Chrome"
        : /Safari\//u.test(userAgent)
          ? "Safari"
          : "Browser";
  const platform = /Windows/u.test(userAgent)
    ? "Windows"
    : /Android/u.test(userAgent)
      ? "Android"
      : /iPhone|iPad|iPod/u.test(userAgent)
        ? "iOS"
        : /Macintosh|Mac OS X/u.test(userAgent)
          ? "macOS"
          : /Linux/u.test(userAgent)
            ? "Linux"
            : null;
  return platform ? `${browser} on ${platform}` : browser;
}

