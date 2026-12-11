// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords } from "@pdpp/display/plain-words";
import type { OwnerSessionView } from "./owner-sessions-data.ts";

export function publicSessionAddress(address: string | null): string | null {
  if (!address) return null;
  const raw = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (raw.startsWith("::ffff:")) return publicSessionAddress(raw.slice(7));
  if (raw.includes(":")) {
    try {
      const normalized = new URL(`http://[${raw}]`).hostname.slice(1, -1);
      // Public unicast is 2000::/3. Local, link-local, loopback, multicast and unspecified are excluded.
      return /^[23][0-9a-f]{3}:/.test(normalized) && !normalized.startsWith("2001:db8:") ? address : null;
    } catch { return null; }
  }
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(raw)) return null;
  const parts = raw.split(".").map(Number);
  if (parts.some(part => part > 255)) return null;
  const [a, b] = parts;
  if (a === undefined || b === undefined || a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19))) return null;
  return address;
}
/**
 * The count line of Signed-in devices. Each signed-in browser or app is one row and counts as one, so two browsers on
 * one computer are two; each row names the browser and the system. Settings and My sign-in both say it in these words.
 */
export function signedInDevices(total: number, language = "en-US"): string {
  if (!total) return "No signed-in devices";
  return countWords(total, { one: "signed-in device", other: "signed-in devices" }, language);
}
/** The list shows five rows until "Show all"; `total` counts every row, and `hidden` is how many the list leaves out. */
export function buildSignedInModel(sessions: readonly OwnerSessionView[], showAll = false) {
  const ordered = [...sessions].sort((a, b) => Number(b.current) - Number(a.current) || b.lastSeenAt - a.lastSeenAt);
  const rows = (showAll ? ordered : ordered.slice(0, 5)).map(row => ({ ...row, ipAddress: publicSessionAddress(row.ipAddress) }));
  return { total: ordered.length, hidden: ordered.length - rows.length, otherCount: ordered.filter(row => !row.current).length, rows };
}
